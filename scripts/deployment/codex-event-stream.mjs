export function createCodexEventStream(onEvent) {
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let buffer='',failed=false,completed=false;
  function consume(text){
    buffer+=text;
    if(buffer.length>1048576)throw Error('OUTPUT_LIMIT');
    while(buffer.includes('\n')){
      const i=buffer.indexOf('\n'),line=buffer.slice(0,i);buffer=buffer.slice(i+1);
      const event=JSON.parse(line);
      if(event.type==='turn.completed')completed=true;
      if(event.type==='error'||event.type==='turn.failed')failed=true;
      onEvent(event);
    }
  }
  return {
    push(chunk){if(failed)return false;try{consume(decoder.decode(chunk,{stream:true}));}catch{failed=true;}return !failed;},
    finish(){try{consume(decoder.decode());}catch{failed=true;}return {valid:!failed&&buffer.length===0&&completed,completed};},
  };
}
