import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import {createHash} from 'node:crypto';

const script=new URL('../scripts/deployment/bootstrap-runtime-identity.sh',import.meta.url);
const source=readFileSync(script,'utf8');
const run=(...args)=>spawnSync('/bin/bash',[script.pathname,...args],{encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin'}});

test('bootstrap has valid bash syntax',()=>{
 const result=spawnSync('/bin/bash',['-n',script.pathname],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});
test('unknown option is rejected before host inspection or mutation',()=>{
 const result=run('--invalid');
 assert.equal(result.status,2);assert.match(result.stderr,/Usage:/);assert.equal(result.stdout,'');
});
test('apply with extra argument is rejected before mutation',()=>{
 const result=run('--apply','extra');
 assert.equal(result.status,2);assert.match(result.stderr,/Usage:/);assert.equal(result.stdout,'');
});
test('explicit apply cannot be used without approved root identity',{
 skip:typeof process.getuid!=='function'||process.getuid()===0
},()=>{
 const result=run('--apply');
 assert.equal(result.status,1);
 assert.match(result.stderr,/BOOTSTRAP_REFUSED: (wrong host|run through the approved exampleuser sudo terminal)/);
 assert.doesNotMatch(result.stdout,/IDENTITY_PREPARED|PREFLIGHT_PASS/);
});
test('check refuses a different host without mutation',{
 skip:process.platform==='linux'&&os.hostname()==='qa-host-example'
},()=>{
 const result=run('--check');assert.equal(result.status,1);assert.match(result.stderr,/wrong host/);
});
test('static scope contract: check exits before account creation and root changes are bounded',()=>{
 assert.ok(source.indexOf('if [[ $mode == --check ]]')<source.indexOf('/usr/bin/mkdir -m 0700'));
 assert.ok(source.indexOf('> "$receipt/acl.before"')<source.indexOf('/usr/sbin/useradd --system'));
 assert.match(source,/--user-group --no-create-home --home-dir/);
 assert.match(source,/--shell \/usr\/sbin\/nologin/);
 assert.doesNotMatch(source,/-K CREATE_/);
 assert.match(source,/defaults=\$\(\/usr\/sbin\/useradd -D\)/);
 assert.match(source,/readonly receipt=\/var\/lib\/bidwise-runtime-bootstrap-v2/);
 assert.match(source,/setfacl -m "u:\$uid:--x"/);
 assert.match(source,/systemctl start "user@\$uid.service"/);
 assert.match(source,/application_deployed=false\\ndb_role_created=false\\nsecret_copied=false/);
 assert.doesNotMatch(source,/\b(?:chmod|chown)\s+-R|NOPASSWD|\buserdel\b|\brm\s+-|\bpsql\b/);
});
// Exercise the exact inner denial-check program without runuser/root access.
const denialProgram=source.match(/\/usr\/bin\/node -e '([\s\S]*?)' -- "\$1"/)[1];
for(const [label,flag,path,expected] of [
 ['allowed access','-r','/dev/null',0],
 ['missing path is not denial','-r','/this-bidwise-test-path-does-not-exist',96],
 ['test execution error','-invalid','/dev/null',96]
])test(`denial check distinguishes ${label}`,()=>{
 const result=spawnSync(process.execPath,['-e',denialProgram,'--',flag,path],{encoding:'utf8'});
 assert.equal(result.status,expected,result.stderr);
});
test('kernel denial accepts only actual permission errors',async()=>{
 const {requireAccess}=await import('../scripts/deployment/verify-existing-runtime-identity.cjs');
 for(const code of ['EACCES','EPERM'])assert.doesNotThrow(()=>requireAccess({accessSync(){throw Object.assign(new Error(),{code});}},'/fixture',4,false));
 for(const code of ['ENOENT','EIO','EINVAL'])assert.throws(()=>requireAccess({accessSync(){throw Object.assign(new Error(),{code});}},'/fixture',4,false),/DENIAL_NOT_PROVEN/);
 assert.throws(()=>requireAccess({accessSync(){}},'/fixture',4,false),/DENIAL_NOT_PROVEN/);
 assert.doesNotThrow(()=>requireAccess({accessSync(){}},'/fixture',4,true));
 assert.doesNotMatch(source,/\/usr\/bin\/test/);
});
test('reviewed launcher pins current bytes before invoking root script',()=>{
 const launcher=readFileSync(new URL('../scripts/deployment/run-reviewed-runtime-bootstrap.sh',import.meta.url),'utf8');
 assert.ok(launcher.indexOf('sha256sum --check --strict')<launcher.indexOf('exec /bin/bash --noprofile --norc "$directory/bootstrap.sh"'));
 assert.match(launcher,/install -o root -g root -m 0700/);
 assert.ok(launcher.includes(createHash('sha256').update(source).digest('hex')));
 assert.match(source,/trap .* EXIT/);
});
