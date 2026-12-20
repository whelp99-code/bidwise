import {createOTP} from '@better-auth/utils/otp';
import {base32} from '@better-auth/utils/base32';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {contractLinkHttpFixture} from './helpers/contract-link-fixture.mjs';

test('internal invitation through offboarding in Chromium',{skip:!process.env.QA_PLAYWRIGHT_MODULE,timeout:90000},async t=>{
 const {chromium}=await import(process.env.QA_PLAYWRIGHT_MODULE);
 const x=await contractLinkHttpFixture(t,{internalQa:true});
 await x.role('Admin');
 const browser=await chromium.launch();
 t.after(()=>browser.close());
 const admin=await browser.newPage(),member=await browser.newPage();
 const email=randomUUID()+'@example.invalid',password=randomUUID()+'Qa!';
 const click=(page,name)=>page.getByRole('button',{name,exact:true}).click();
 for(const p of [admin,member])p.setDefaultTimeout(6000);
 admin.on('dialog',dialog=>dialog.accept());
 const authenticators=new WeakMap();
 async function login(page,mail,pw,enroll){
  await page.goto(x.origin);
  await page.fill('#sessionEmail',mail);
  await page.fill('#sessionPassword',pw);
  await click(page,'로그인');
  if(enroll){
   await page.fill('#enrollPassword',pw);
   await click(page,'등록 정보 보기');
   const key=await page.inputValue('#totpSecret');
   authenticators.set(page,createOTP(new TextDecoder().decode(base32.decode(key))));
   await page.check('#setupConfirmed');
   await click(page,'인증 코드 입력');
  }
  await page.waitForSelector('#totpCode');
  await page.fill('#totpCode',await authenticators.get(page).totp());
  await click(page,'코드 확인');
  await page.waitForSelector('#workspaceLogout');
 }
 await login(admin,x.user.email,x.password,true);
 await admin.click('#invitation-management summary');
 await admin.fill('#invitation-email',email);
 await admin.selectOption('#invitation-role','Analyst');
 await click(admin,'초대 준비 저장');
 await admin.waitForSelector('#internal-accept-link');
 const link=await admin.inputValue('#internal-accept-link');
 assert.ok(link.startsWith(x.origin+'/accept-invitation.html#'));
 await member.goto(link);
 await member.fill('[name=name]','QA Member');
 assert.ok(member.url()===x.origin+'/accept-invitation.html');
 await member.fill('[name=password]',password);
 await click(member,'내부 계정 생성');
 await member.getByText(/계정이 생성되었습니다/).waitFor();
 const {rows:[{id}]}=await x.pool.query('SELECT id FROM auth_user WHERE email=$1',[email]);
 await login(member,email,password,true);
 const status=async path=>(await member.request.get(x.origin+path)).status();
 assert.equal(await status('/api/v1/session'),200);
 assert.equal(await status('/api/v1/users'),403);
 await admin.reload();
 await admin.click('#invitation-management summary');
 await admin.selectOption('#invitation-selection',link.split('#')[1].split('.')[0]);
 assert.ok((await admin.innerText('#invitation-management')).includes('수락 완료'));
 await admin.click('#user-management summary');
 const field=name=>admin.getByLabel(name,{exact:true});

 for(const active of [true,false]){
  await field('관리할 사용자').selectOption(id);
  if(active)await field('변경할 역할').selectOption('Viewer');
  else{
   await field('계정 접근 상태').selectOption('false');
   await field('변경 사유').selectOption('ACCESS_SUSPENDED');
  }
  const saved=admin.waitForResponse(r=>r.url().endsWith('/api/v1/users')&&r.request().method()==='POST');
  await click(admin,'사용자 변경 저장');
  assert.equal((await saved).status(),200);
  assert.equal(await status('/api/v1/session'),401);
  assert.equal((await x.pool.query('SELECT 1 FROM auth_session WHERE "userId"=$1',[id])).rowCount,0);
  if(active)await login(member,email,password,false);
 }
 const org=x.principal.organizationId;
 assert.deepEqual((await x.pool.query('SELECT organization_id,role,active FROM workflow_member WHERE actor_id=$1',[id])).rows,[{organization_id:org,role:'Viewer',active:false}]);
 assert.equal((await x.pool.query('SELECT 1 FROM invitation_acceptance_event WHERE user_id=$1 AND organization_id=$2',[id,org])).rowCount,1);
 assert.equal((await x.pool.query('SELECT 1 FROM user_management_revision WHERE target_id=$1 AND organization_id=$2',[id,org])).rowCount,2);
 const foreign=randomUUID(),outsider=randomUUID();
 await x.pool.query("INSERT INTO organization(id,name,slug) VALUES($1,'QA Other','qa-other')",[foreign]);
 await x.pool.query("INSERT INTO auth_user(id,name,email,\"emailVerified\") VALUES($1,'Outside',$2,true)",[outsider,outsider+'@example.invalid']);
 await x.pool.query("INSERT INTO workflow_member VALUES($1,$2,'Viewer',true)",[foreign,outsider]);
 const users=await (await admin.request.get(x.origin+'/api/v1/users')).json();
 assert.ok(users.items.some(u=>u.id===id)&&!users.items.some(u=>u.id===outsider));
 await admin.fill('#invitation-email',randomUUID()+'@example.invalid');
 await click(admin,'초대 준비 저장');
 await admin.waitForSelector('#internal-accept-link');
 const [invitationId,token]=(await admin.inputValue('#internal-accept-link')).split('#')[1].split('.');
 const accept=()=>member.request.post(x.origin+'/api/v1/invitations/accept',{headers:{origin:x.origin},data:{invitationId,token,name:'Pending',password,requestId:randomUUID()}});
 await x.reconfigure(false);
 assert.equal((await accept()).status(),503);
 assert.equal((await x.pool.query('SELECT 1 FROM invitation_acceptance WHERE invitation_id=$1',[invitationId])).rowCount,0);
 assert.equal((await x.pool.query('SELECT 1 FROM invitation_acceptance WHERE user_id=$1',[id])).rowCount,1);
 await admin.click('#workspaceLogout');
 await admin.waitForSelector('#sessionEmail');
 assert.equal((await admin.request.get(x.origin+'/api/v1/session')).status(),401);
});
