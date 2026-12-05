// Patches SwiftLaTeX's pdfTeX worker script so it runs against Papyr's own
// static TeX tree instead of SwiftLaTeX's lookup service (#35).
//
// Upstream resolves every file TeX asks for with a synchronous request to
// https://texlive2.swiftlatex.com/, a server that runs kpathsea and answers
// with the file plus a `fileid` header. A self-hosted Papyr must not contact
// a third party, and a static file server cannot run kpathsea, so the lookup
// is replaced:
//
//  * The TeX tree is published flat, one file per basename, under
//    <tree>/pdftex/<name>, with <tree>/index.json listing the names. The
//    build resolves basename clashes once, the way kpathsea's search order
//    would, so the runtime only needs a set lookup plus kpathsea's
//    "try the format's default suffix" rule.
//  * A name missing from the index is answered locally as "not found",
//    without a request. That keeps a miss from reaching the server's
//    single-page fallback (which answers unknown extensionless paths with
//    index.html and a 200).
//  * The tree's base URL defaults to the directory above the engine script,
//    so the stock third-party endpoint is never contacted.
//  * A few commands are added for the compile worker: preload files cached
//    in IndexedDB, report which files were downloaded, write a whole project
//    (with subdirectories and binary files) and read files back.
//
// The patch is applied by scripts/fetch-texlive.mjs to the pinned upstream
// release and verified by exact substring matches, so an upstream change
// fails the fetch instead of silently producing a half-patched engine.

const LOOKUP_START = 'let texlive404_cache={};';
const LOOKUP_END = 'var moduleOverrides=';
const ENDPOINT = 'self.texlive_endpoint="https://texlive2.swiftlatex.com/";';

// Runs inside the engine's classic worker scope, next to Emscripten's FS.
const LOOKUP = String.raw`
let papyrIndex=null;
self.papyrFetched=[];
function papyrLoadIndex(){
  if(papyrIndex!==null){return papyrIndex}
  papyrIndex=Object.create(null);
  const xhr=new XMLHttpRequest;
  xhr.open("GET",self.texlive_endpoint+"index.json",false);
  try{xhr.send()}catch(err){self.memlog+="! Papyr: the TeX file index could not be loaded.\n";return papyrIndex}
  if(xhr.status===200){
    try{const names=JSON.parse(xhr.responseText).files;for(let i=0;i<names.length;i++){papyrIndex[names[i]]=1}}
    catch(err){self.memlog+="! Papyr: the TeX file index is not valid JSON.\n"}
  }else{self.memlog+="! Papyr: the TeX file index is missing (HTTP "+xhr.status+").\n"}
  return papyrIndex
}
const papyrSuffixes={3:[".tfm"],4:[".afm"],6:[".bib"],7:[".bst"],10:[".fmt"],11:[".map"],20:[".ofm",".tfm"],23:[".ovf",".vf"],26:[".tex"],32:[".pfb",".pfa"],33:[".vf"],44:[".enc"]};
function papyrCandidates(name,format){
  const sufs=papyrSuffixes[format]||[];
  const hasSuffix=sufs.some(function(s){return name.endsWith(s)});
  if(hasSuffix){return [name]}
  const withSuffix=sufs.map(function(s){return name+s});
  // kpathsea tries "name.tex" first only when the name has no extension of
  // its own; "file.cfg" is looked up as given before "file.cfg.tex".
  if(format===26&&/\.[A-Za-z0-9]+$/.test(name)){return [name].concat(withSuffix)}
  return withSuffix.concat([name])
}
function papyrHave(path){try{return FS.analyzePath(path).exists}catch(err){return false}}
function papyrFind(reqname,format){
  if(reqname.includes("/")){return null}
  const index=papyrLoadIndex();
  const cands=papyrCandidates(reqname,format);
  for(let i=0;i<cands.length;i++){
    const name=cands[i];
    if(!index[name]&&!papyrHave(TEXCACHEROOT+"/"+name)){continue}
    const savepath=TEXCACHEROOT+"/"+name;
    if(papyrHave(savepath)){return savepath}
    // Delivered to the compile worker while this thread is still blocked in
    // the download below, so the UI can name the file being fetched.
    self.postMessage({result:"progress",cmd:"papyr:fetching",name:name});
    const xhr=new XMLHttpRequest;
    xhr.open("GET",self.texlive_endpoint+"pdftex/"+encodeURIComponent(name),false);
    xhr.timeout=15e4;
    xhr.responseType="arraybuffer";
    try{xhr.send()}catch(err){self.memlog+="! Papyr: could not download "+name+" from the TeX tree.\n";return null}
    if(xhr.status!==200){self.memlog+="! Papyr: the TeX tree is missing "+name+" (HTTP "+xhr.status+").\n";return null}
    FS.writeFile(savepath,new Uint8Array(xhr.response));
    self.papyrFetched.push(name);
    return savepath
  }
  return null
}
function kpse_find_file_impl(nameptr,format,_mustexist){
  const found=papyrFind(UTF8ToString(nameptr),format);
  return found===null?0:allocate(intArrayFromString(found),"i8",ALLOC_NORMAL)
}
function kpse_find_pk_impl(nameptr,dpi){return 0}
`;

// Appended after the upstream script, wrapping its message handler.
const COMMANDS = String.raw`
;(function(){
  function papyrMkdirs(path){
    const parts=path.split("/");let cur="";
    for(let i=0;i<parts.length-1;i++){cur+=(cur?"/":"")+parts[i];const full=WORKROOT+"/"+cur;if(!papyrHave(full)){FS.mkdir(full)}}
  }
  function papyrSafe(path){return typeof path==="string"&&path.length>0&&!path.startsWith("/")&&path.split("/").indexOf("..")===-1&&path.indexOf("\0")===-1}
  const upstream=self.onmessage;
  self.onmessage=function(ev){
    const data=ev.data||{};
    const cmd=data.cmd;
    try{
      if(cmd==="papyr:preload"){
        const files=data.files||[];
        for(let i=0;i<files.length;i++){const f=files[i];if(!papyrSafe(f.name)||f.name.includes("/")){continue}FS.writeFile(TEXCACHEROOT+"/"+f.name,f.data)}
        self.postMessage({result:"ok",cmd:cmd,count:files.length});return
      }
      if(cmd==="papyr:fetched"){
        const names=self.papyrFetched.splice(0);
        const files=names.map(function(n){return {name:n,data:FS.readFile(TEXCACHEROOT+"/"+n)}});
        self.postMessage({result:"ok",cmd:cmd,files:files});return
      }
      if(cmd==="papyr:project"){
        if(data.clean){cleanDir(WORKROOT)}
        const files=data.files||[];
        for(let i=0;i<files.length;i++){
          const f=files[i];
          if(!papyrSafe(f.path)){self.postMessage({result:"failed",cmd:cmd,error:"Unsafe project path: "+f.path});return}
          papyrMkdirs(f.path);FS.writeFile(WORKROOT+"/"+f.path,f.data)
        }
        self.postMessage({result:"ok",cmd:cmd});return
      }
      if(cmd==="papyr:readfiles"){
        const out=[];const paths=data.paths||[];
        for(let i=0;i<paths.length;i++){const p=paths[i];if(papyrSafe(p)&&papyrHave(WORKROOT+"/"+p)){out.push({path:p,data:FS.readFile(WORKROOT+"/"+p)})}}
        self.postMessage({result:"ok",cmd:cmd,files:out});return
      }
    }catch(err){self.postMessage({result:"failed",cmd:cmd,error:String(err&&err.message||err)});return}
    return upstream.call(self,ev)
  }
})();
`;

export function patchEngine(source) {
  const a = source.indexOf(LOOKUP_START);
  const b = source.indexOf(LOOKUP_END);
  if (a < 0 || b < 0 || b < a) throw new Error('patch-engine: lookup block not found; upstream changed');
  if (source.indexOf(ENDPOINT) < 0) throw new Error('patch-engine: endpoint default not found; upstream changed');
  if (source.indexOf('self["onmessage"]=function(ev)') < 0) throw new Error('patch-engine: message handler not found');
  let out = source.slice(0, a) + 'let texlive404_cache={};let texlive200_cache={};' + LOOKUP + source.slice(b);
  out = out.replace(ENDPOINT,
    'self.texlive_endpoint=new URL("../",self.location.href).href;');
  out += COMMANDS;
  if (/https?:\/\/[^\s"'`)]*swiftlatex\.com\b/i.test(out)) {
    throw new Error('patch-engine: a third-party URL survived the patch');
  }
  return out;
}
