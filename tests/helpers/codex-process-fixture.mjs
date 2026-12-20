import {readFile,stat,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
const mode=process.argv[2],emit=v=>process.stdout.write(JSON.stringify(v)+'\n');
let input='';for await(const chunk of process.stdin)input+=chunk;
if(mode==='pipe-free-descendant'){
 const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});child.unref();
 await writeFile(process.argv[3],String(child.pid));setInterval(()=>{},1000);
}
else if(mode==='descendant'){spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:['ignore',1,2]}).unref();}
else if(mode==='invalid-utf8'||mode==='invalid-json'){process.stdout.write(mode==='invalid-utf8'?Buffer.from([0xff]):'{invalid}\n');setInterval(()=>{},1000);}
else if(mode==='hang'){process.on('SIGTERM',()=>{});setInterval(()=>{},1000);}
else if(mode==='limit'){process.stderr.write('private-fixture-value usage limit exceeded');emit({type:'error',message:'quota exceeded'});process.exitCode=1;}
else {
 emit({type:'thread.started',thread_id:'0199a213-81c0-7800-8aa1-bbab2a035a53'});emit({type:'turn.started'});
 if(mode==='tool'){emit({type:'item.started',item:{type:'mcp_tool_call'}});setInterval(()=>{},1000);}
 else if(mode==='large')process.stdout.write('x'.repeat(1048577));
 else {
  const parsed=JSON.parse(await readFile('output-schema.json','utf8'));
  const result={ok:true,input,privateTemp:(await stat('.')).mode%512===448,privateSchema:(await stat('output-schema.json')).mode%512===384,
   inheritedKey:Boolean(process.env.DATA_GO_KR_SERVICE_KEY||process.env.OPENAI_API_KEY||process.env.DATABASE_URL),schemaType:parsed.type};
  emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(mode==='null'?null:mode==='wrong-shape'?{}:result)}});
  if(mode!=='incomplete')emit({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:0,output_tokens:4}});
  if(mode==='trailing')process.stdout.write('{"type":"error"}');
  if(mode==='duplicate')emit({type:'turn.completed'});
 }
}
