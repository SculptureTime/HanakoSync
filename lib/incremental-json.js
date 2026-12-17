// Incremental parser for authenticated, canonical UTF-8 backup JSON.
// No aggregate serialized document is retained. Containers and individual
// strings are materialized as required by the existing host API.
export async function parseIncrementalJson(chunks){
  const bad=()=>new Error('索引 JSON 格式无效或不完整'),stack=[];
  let root,hasRoot=false,mode='normal',parts=[],token='',digits='',keyString=false;
  const special=/["\\\x00-\x1f]/g;
  function top(){return stack.at(-1);}
  function value(v){
    const t=top();
    if(!t){if(hasRoot)throw bad();root=v;hasRoot=true;return;}
    if(t.kind==='a'&&(t.state==='first'||t.state==='value')){t.value.push(v);t.state='after';return;}
    if(t.kind==='o'&&t.state==='value'){
      if(Object.hasOwn(t.value,t.key))throw bad();
      Object.defineProperty(t.value,t.key,{value:v,writable:true,enumerable:true,configurable:true});t.key=undefined;t.state='after';return;
    }
    throw bad();
  }
  function wantsValue(){const t=top();return !t?!hasRoot:t.state==='value'||t.kind==='a'&&t.state==='first';}
  function stringDone(){
    const s=parts.join('');parts=[];mode='normal';
    if(keyString){
      const t=top();if(!t||t.kind!=='o'||!['first','key'].includes(t.state)||Object.hasOwn(t.value,s))throw bad();t.key=s;t.state='colon';
    }else value(s);
  }
  function primitiveDone(){
    if(!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(token))throw bad();
    const v=JSON.parse(token);if(typeof v==='number'&&!Number.isFinite(v))throw bad();token='';mode='normal';value(v);
  }
  const escapes={'"':'"','\\':'\\','/':'/','b':'\b','f':'\f','n':'\n','r':'\r','t':'\t'};
  const ws=c=>c===' '||c==='\t'||c==='\r'||c==='\n';
  for await(const block of chunks){
    if(typeof block!=='string')throw bad();
    for(let i=0;i<block.length;){
      const c=block[i];
      if(mode==='string'){
        special.lastIndex=i;const match=special.exec(block);
        if(!match){parts.push(block.slice(i));break;}
        if(match.index>i)parts.push(block.slice(i,match.index));i=match.index+1;
        if(match[0]==='"')stringDone();else if(match[0]==='\\')mode='escape';else throw bad();
        continue;
      }
      if(mode==='escape'){
        i++;if(c==='u'){digits='';mode='unicode';}
        else if(Object.hasOwn(escapes,c)){parts.push(escapes[c]);mode='string';}
        else throw bad();continue;
      }
      if(mode==='unicode'){
        if(!/^[0-9a-fA-F]$/.test(c))throw bad();digits+=c;i++;
        if(digits.length===4){parts.push(String.fromCharCode(parseInt(digits,16)));digits='';mode='string';}continue;
      }
      if(mode==='primitive'){
        if(ws(c)||c===','||c===']'||c==='}')primitiveDone();
        else{token+=c;if(token.length>128)throw bad();i++;}continue;
      }
      if(ws(c)){i++;continue;}
      const t=top();i++;
      if(t?.state==='colon'){if(c!==':')throw bad();t.state='value';continue;}
      if(t?.state==='after'){
        if(c===',' ){t.state=t.kind==='a'?'value':'key';continue;}
        if(c===(t.kind==='a'?']':'}')){stack.pop();continue;}
        throw bad();
      }
      if(t?.state==='first'&&c===(t.kind==='a'?']':'}')){stack.pop();continue;}
      if(t?.kind==='o'&&(t.state==='first'||t.state==='key')){
        if(c!=='"')throw bad();parts=[];keyString=true;mode='string';continue;
      }
      if(!wantsValue())throw bad();
      if(c==='{'){const obj={};value(obj);stack.push({kind:'o',value:obj,state:'first'});}
      else if(c==='['){const arr=[];value(arr);stack.push({kind:'a',value:arr,state:'first'});}
      else if(c==='"'){parts=[];keyString=false;mode='string';}
      else if(c==='-'||/[0-9tfn]/.test(c)){token=c;mode='primitive';}
      else throw bad();
    }
  }
  if(mode==='primitive')primitiveDone();
  if(mode!=='normal'||stack.length||!hasRoot)throw bad();
  return root;
}
