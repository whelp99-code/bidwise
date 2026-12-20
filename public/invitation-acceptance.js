const form=document.querySelector('#acceptanceForm');
const state=document.querySelector('#acceptanceState');
const button=form.querySelector('button');
let match=/^#([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
history.replaceState(null,'',location.pathname);
const requestId=crypto.randomUUID();
form.hidden=!match;
state.textContent=match?'수락한 뒤 로그인하고 인증 앱을 등록하세요.':'수락 링크를 다시 확인하세요.';
function clear(){match=null;form.reset();form.hidden=true;}
window.addEventListener('pagehide',clear);
form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(!match||button.disabled)return;
 button.disabled=true;
 const data=new FormData(form);
 const body={invitationId:match[1],token:match[2],name:data.get('name').trim(),password:data.get('password'),requestId};
 try{
  const response=await fetch('/api/v1/invitations/accept',{method:'POST',credentials:'omit',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  if(response.status===409){clear();state.textContent='사용할 수 없는 초대입니다. 관리자에게 확인하세요.';return;}
  if(response.status===400){state.textContent='이름과 비밀번호를 확인하세요.';return;}
  if(!response.ok||(await response.json()).status!=='ACCEPTED')throw Error();
  clear();state.textContent='계정이 생성되었습니다. 로그인 후 인증 앱을 등록하세요.';
 }catch{state.textContent='결과를 확인하지 못했습니다. 같은 정보로 다시 시도하세요.';}
 finally{button.disabled=false;}
});
