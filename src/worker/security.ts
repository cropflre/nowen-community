import type { Context } from 'hono';
export { passwordHash, verifyPassword } from './passwords';
export type CommunityBindings={DB:D1Database;ASSETS:Fetcher;MEDIA:R2Bucket;TURNSTILE_SECRET_KEY?:string;PASSWORD_PEPPER?:string;TURNSTILE_SITE_KEY?:string;LOCAL_TEST_TURNSTILE?:string;MODERATION_QQ_SMTP?:string;PLUGIN_QUEUE_TOKEN?:string};
type C=Context<{Bindings:CommunityBindings}>;
export type Actor={id:string;username:string;displayName:string;role:'member'|'moderator'|'admin'};
const sessionCookie='nowen_community_session';
const encoder=new TextEncoder();
export const seconds=()=>Math.floor(Date.now()/1000);
const hex=(buffer:ArrayBuffer)=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
export async function sha256(value:string){return hex(await crypto.subtle.digest('SHA-256',encoder.encode(value)));}
const randomHex=(bytes=32)=>Array.from(crypto.getRandomValues(new Uint8Array(bytes)),b=>b.toString(16).padStart(2,'0')).join('');
export function randomId(){return crypto.randomUUID();}
export function denyCrossSite(c:C){const origin=c.req.header('Origin');const expected=new URL(c.req.url).origin;if(origin!==expected)return true;const site=c.req.header('Sec-Fetch-Site');return Boolean(site&&site!=='same-origin'&&site!=='none');}
export async function parseBody(c:C,maxBytes=16000):Promise<Record<string,unknown>|null>{if(!c.req.header('Content-Type')?.toLowerCase().startsWith('application/json'))return null;const len=Number(c.req.header('Content-Length')||'0');if(len>maxBytes)return null;try{const raw=await c.req.text();if(encoder.encode(raw).byteLength>maxBytes)return null;const value:unknown=JSON.parse(raw);return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}catch{return null;}}
export const stringField=(obj:Record<string,unknown>,field:string,max:number)=>typeof obj[field]==='string'&&obj[field].length<=max?obj[field] as string:null;
export async function getActor(c:C):Promise<Actor|null>{const cookie=c.req.header('Cookie')||'';const token=cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith(sessionCookie+'='))?.slice(sessionCookie.length+1);if(!token||!/^[a-f0-9]{64}$/.test(token))return null;const hash=await sha256(token);const row=await c.env.DB.prepare("SELECT u.id,u.username,u.display_name AS displayName,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.state='active'").bind(hash,seconds()).first<Actor>();return row??null;}
export async function requireActor(c:C){const actor=await getActor(c);return actor;}
export async function createSession(c:C,userId:string){const token=randomHex(32);const now=seconds();await c.env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').bind(await sha256(token),userId,now+604800,now).run();const secure=new URL(c.req.url).protocol==='https:'?'; Secure':'';c.header('Set-Cookie',sessionCookie+'='+token+'; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800'+secure);}
export async function revokeSession(c:C){const cookie=c.req.header('Cookie')||'';const token=cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith(sessionCookie+'='))?.slice(sessionCookie.length+1);if(token&&/^[a-f0-9]{64}$/.test(token))await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(token)).run();c.header('Set-Cookie',sessionCookie+'=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'+(new URL(c.req.url).protocol==='https:'?'; Secure':''));}
export async function rateLimit(c:C,scope:string,limit:number,period=600){const ip=c.req.header('CF-Connecting-IP')||'local';const bucket=await sha256(scope+'|'+ip);const now=seconds();await c.env.DB.prepare('INSERT INTO request_limits(bucket,hits,expires_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN expires_at<=? THEN 1 ELSE hits+1 END,expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END').bind(bucket,now+period,now,now,now+period).run();const row=await c.env.DB.prepare('SELECT hits FROM request_limits WHERE bucket=?').bind(bucket).first<{hits:number}>();return (row?.hits??0)<=limit;}
export function validRequestKey(value:string|null){return value!==null&&/^[a-zA-Z0-9_-]{12,90}$/.test(value);}
export const oneLine=(s:string)=>s.trim().replace(/\s+/g,' ');
