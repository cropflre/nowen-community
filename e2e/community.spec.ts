import {execFileSync} from 'node:child_process';
import {strToU8,zipSync} from 'fflate';
import {test,expect} from '@playwright/test';
test('community home, themes and responsive navigation',async({page,isMobile})=>{
 await page.goto('/');
 await expect(page.getByRole('heading',{level:1,name:'弄文社区'})).toBeVisible();
 await expect(page.getByText('NAS 装好了可以来晒，装到一半卡住了也可以来问。')).toBeVisible();
 await expect(page.getByText('PRIVATE BETA')).toHaveCount(0);
 const before=await page.locator('html').getAttribute('data-theme');
 await page.getByRole('button',{name:'切换明暗主题'}).click();
 await expect(page.locator('html')).toHaveAttribute('data-theme',before==='dark'?'light':'dark');
 if(isMobile){
  await page.getByRole('button',{name:'打开导航'}).click();
  await expect(page.getByRole('navigation',{name:'社区板块'})).toBeVisible();
  await expect(page.getByText('开放注册 · 内容先审')).toBeVisible();
  await page.getByRole('button',{name:'关闭导航'}).click();
 }else{
  await expect(page.getByText('开放注册 · 内容先审')).toBeVisible();
 }
});
test('open registration, draft autosave and pending-only submission',async({page})=>{
 await page.goto('/');
 await page.getByRole('button',{name:/登录 \/ 注册/}).click();
 await page.getByRole('button',{name:'免费注册'}).click();
 const username='e2e'+Date.now().toString(36).slice(-10);
 // Exercise the actual Worker API with a 5-digit password without consuming an
 // extra register request in the shared Phase 2 + 3 smoke rate-limit bucket.
 const tooShort=await page.request.post('/api/v1/auth/register',{
  headers:{Origin:'http://127.0.0.1:5173'},
  data:{username:'short'+username,displayName:'不足六位',password:'63847'}
 });
 expect(tooShort.status()).toBe(400);
 expect((await tooShort.json()).error).toBe('INVALID_INPUT');
 await page.getByPlaceholder('英文字母、数字或下划线').fill(username);
 await page.getByPlaceholder('在社区展示的名称').fill('测试创作者');
 await page.getByPlaceholder('至少 6 位密码').fill('638472');
 await expect(page.getByPlaceholder('管理员提供的一次性邀请码')).toHaveCount(0);
 await page.getByRole('button',{name:'创建账号'}).click();
 await expect(page.getByRole('button',{name:/测试创作者.*账号/})).toBeVisible({timeout:15000});
 await page.getByRole('button',{name:'发帖'}).first().click();
 await page.getByPlaceholder('用一句话描述你想讨论的事情').fill('我的第一篇弄文社区话题');
 await page.getByPlaceholder('分享你的想法，支持 Markdown 语法…').fill('这是通过 Playwright 浏览器端测试发布的 Markdown 内容。');
 await expect(page.getByRole('status')).toContainText(/草稿已保存|保存中/,{timeout:15000});
 await expect(page.getByRole('button',{name:'加粗'})).toBeVisible();
 await page.getByRole('dialog',{name:'发帖'}).getByRole('button',{name:'发帖'}).click();
 await expect(page.getByText('已提交，等待审核')).toBeVisible({timeout:15000});
 await page.getByRole('button',{name:'我的帖子'}).click();
 await expect(page.getByRole('dialog',{name:'我的帖子'})).toBeVisible();
 await expect(page.getByText('我的第一篇弄文社区话题')).toBeVisible();
 await page.getByRole('button',{name:'关闭'}).click();
 await page.getByRole('button',{name:/测试创作者.*账号/}).click();
 await expect(page.getByRole('dialog',{name:'账号设置'})).toBeVisible();
 await page.getByRole('button',{name:'关闭'}).click();
 const me=await page.request.get('/api/v1/me/topics');
 expect(me.ok()).toBeTruthy();
 const json=await me.json();
 expect(json.items.some((item:{status:string;title:string})=>item.title==='我的第一篇弄文社区话题'&&item.status==='pending')).toBeTruthy();
 // 复用已登录的社区成员，不额外消耗注册限流额度。
 await page.goto('/plugins/submit');
 const manifest={id:'example.editor',name:'段落整理助手',version:'1.0.0',apiVersion:2,runtime:'sandbox-js',license:'MIT',
   main:'index.js',actions:[{id:'format',name:'整理'}],permissions:[]};
 const bytes=zipSync({'demo/manifest.json':strToU8(JSON.stringify(manifest)),'demo/index.js':strToU8('throw Error("不执行")'),'demo/README.md':strToU8('整理空白段落')});
 await page.getByLabel('选择插件').setInputFiles({name:'demo.zip',mimeType:'application/zip',buffer:Buffer.from(bytes)});
 await expect(page.getByLabel('插件介绍')).toHaveValue('整理空白段落');
 await page.getByRole('button',{name:'保存草稿'}).click();
 await expect(page.getByRole('alert')).toContainText('注册满 24 小时');
 // 只调整本次新建的本地测试用户，生产逻辑始终检查账号年龄。
 execFileSync('node_modules/.bin/wrangler',['d1','execute','nowen-community-db','--local','--command',
   "UPDATE users SET created_at=unixepoch()-172800 WHERE username='"+username+"'"]);
 const screenshot=await page.evaluate(async()=>{
   const canvas=document.createElement('canvas');
   canvas.width=750;canvas.height=650;
   const ctx=canvas.getContext('2d')!,pixels=ctx.createImageData(750,650);
   for(let i=0;i<pixels.data.length;i+=65536)crypto.getRandomValues(pixels.data.subarray(i,i+65536));
   ctx.putImageData(pixels,0,0);
   return canvas.toDataURL('image/png').split(',')[1];
 });
 const buffer=Buffer.from(screenshot,'base64');
 expect(buffer.length).toBeGreaterThan(300000);
 await page.locator('input[type=file][multiple]').setInputFiles({name:'preview.png',mimeType:'image/png',buffer});
 await page.getByRole('button',{name:'保存草稿'}).click();
 await page.getByText('继续编辑').click();
 await page.getByRole('checkbox').check();
 await page.getByRole('button',{name:'提交审核'}).click();
 await expect(page.locator('.plugin-card')).toContainText('待审核');
 const pending=(await (await page.request.get('/api/v1/plugins?scope=mine')).json()).items;
 expect(pending).toHaveLength(1);
 const preview=await page.request.get('/api/v1/plugins/'+pending[0].id+'/0');
 expect(preview.status()).toBe(200);
 expect((await preview.body()).length).toBeLessThanOrEqual(300000);
 expect((await page.request.get('/api/v1/plugins?scope=review')).status()).toBe(403);
 expect((await (await page.request.get('/api/v1/plugins?plugin='+pending[0].pluginId)).json()).items).toHaveLength(0);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('resolution filters and bookmarks entry are present for members',async({page})=>{
 await page.goto('/');
 await expect(page.getByRole('group',{name:'解决状态筛选'})).toBeVisible();
 // Data-independent: either the empty state shows, or every listed row carries the matching tag.
 await page.getByRole('button',{name:'待解决'}).click();
 await page.waitForFunction(()=>{
  const rows=document.querySelectorAll('.topic-row');
  return rows.length===0?document.body.innerText.includes('当前没有待解决的问题'):rows.length===document.querySelectorAll('.topic-row .open-tag').length;
 });
 await page.getByRole('button',{name:'已解决'}).click();
 await page.waitForFunction(()=>{
  const rows=document.querySelectorAll('.topic-row');
  return rows.length===0?document.body.innerText.includes('还没有已解决的问题'):rows.length===document.querySelectorAll('.topic-row .solved-tag').length;
 });
 await expect(page.getByRole('button',{name:'我的收藏'})).toHaveCount(0);
 // Mock the member session so this test does not consume the shared register rate-limit budget.
 const member={id:'e2e-member',username:'e2emember',displayName:'收藏测试用户',role:'member'};
 await page.route('**/api/v1/me',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({user:member})}));
 await page.route('**/api/v1/me/bookmarks',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({items:[]})}));
 await page.reload();
 await expect(page.getByRole('button',{name:'我的收藏'})).toBeVisible();
 await page.getByRole('button',{name:'我的收藏'}).click();
 await expect(page.getByRole('dialog',{name:'我的收藏'})).toBeVisible();
 await expect(page.getByText('还没有收藏话题。在帖子下方点击「☆ 收藏」即可保存。')).toBeVisible();
 await page.getByRole('button',{name:'关闭'}).click();
});
test('admin page is denied to non-administrators',async({page})=>{
 await page.goto('/admin');
 await expect(page.getByRole('heading',{name:'无访问权限'})).toBeVisible();
});

test('Turnstile only appears when interactive verification is needed',async({page})=>{
 await page.route('**/api/v1/security/turnstile',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({required:true,siteKey:'test-site-key'})}));
 await page.addInitScript(()=>{
  const w=window as unknown as {turnstile:{render:(el:HTMLElement,options:{appearance:string;callback:(token:string)=>void})=>number;remove:()=>void}};
  w.turnstile={
   render(el,options){el.dataset.appearance=options.appearance;queueMicrotask(()=>options.callback('mock-verified-token'));return 1;},
   remove(){},
  };
 });
 await page.goto('/');
 await page.getByRole('button',{name:/登录 \/ 注册/}).click();
 await expect(page.locator('.turnstile-panel [data-appearance]')).toHaveAttribute('data-appearance','interaction-only');
 await expect(page.getByText('提交前请完成人机验证')).toHaveCount(0);
});
