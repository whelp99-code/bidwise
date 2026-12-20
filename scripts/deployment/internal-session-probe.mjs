import {createOTP} from '@better-auth/utils/otp';
import {base32} from '@better-auth/utils/base32';
// One-time synthetic MFA enrollment probe; do not rerun after successful enrollment.
const origin='http://127.0.0.1:4327',cookies=new Map();let stage='CONFIG';
async function request(path,body){const r=await fetch(origin+path,{method:body?'POST':'GET',headers:{origin,...(body?{'content-type':'application/json'}:{}),cookie:[...cookies].map(([k,v])=>`${k}=${v}`).join('; ')},...(body?{body:JSON.stringify(body)}:{})});for(const raw of r.headers.getSetCookie()){const pair=raw.split(';')[0],i=pair.indexOf('=');cookies.set(pair.slice(0,i),pair.slice(i+1));}const value=await r.json();if(r.status!==200)throw Error('HTTP_'+r.status);return value;}
try{
 if(!process.env.INTERNAL_QA_EMAIL?.endsWith('@example.invalid')||!process.env.INTERNAL_QA_PASSWORD)throw Error('SYNTHETIC_CONFIG_REQUIRED');
 stage='RUNTIME';const runtime=await request('/api/runtime');if(runtime.authMode!=='SESSION')throw Error('SESSION_REQUIRED');
 stage='SIGN_IN';
 await request('/api/auth/sign-in/email',{email:process.env.INTERNAL_QA_EMAIL,password:process.env.INTERNAL_QA_PASSWORD});
 stage='ENROLL';const enrollment=await request('/api/auth/two-factor/enable',{password:process.env.INTERNAL_QA_PASSWORD});
 const secret=new TextDecoder().decode(base32.decode(new URL(enrollment.totpURI).searchParams.get('secret')));
 stage='VERIFY';await request('/api/auth/two-factor/verify-totp',{code:await createOTP(secret).totp()});
 stage='SESSION';const session=await request('/api/session');if(session.state!=='READY')throw Error('MFA_NOT_READY');
 stage='LIST';const list=await request('/api/v1/tenders');
 console.log(JSON.stringify({status:'SESSION_MFA_VERIFIED',runtimeMode:runtime.authMode,state:session.state,listKeys:Object.keys(list),tenderCount:list.items?.length??null,scope:'SYNTHETIC_ADMIN_READ_ONLY_PROBE'}));
}catch{console.error(JSON.stringify({code:'INTERNAL_SESSION_PROBE_FAILED',stage}));process.exitCode=1;}
finally{if(cookies.size)try{await request('/api/auth/sign-out',{});}catch{console.error('SESSION_SIGNOUT_UNCONFIRMED');process.exitCode=1;}}
