import type {MediaPanel} from '../shared/types.js'

type Choice = 'pickCache'|'pickModel'
type Invoke = (action:string, args:Record<string,unknown>, ok:()=>void, fail:(message:string)=>void)=>void

export function mediaPanel(doc:Document, invoke:Invoke, choose?:(action:Choice)=>Promise<string|null>){
  const el=(id:string)=>doc.getElementById(id)!
  const button=(id:string)=>el(id) as HTMLButtonElement
  const field=(id:string)=>el(id) as HTMLInputElement
  const cache=field('cacheDir'),model=field('modelDir')
  const pathMessage=(message:string,error=false)=>{
    el('pathStatus').textContent=message
    el('pathStatus').classList.toggle('failed',error)
  }
  let state:MediaPanel|undefined
  let busy=false,editing=false,picking=false,actionError=''
  function render(){
    const s=state
    if(s && !editing){
      cache.value=s.cacheDir
      model.value=s.modelDir
    }
    const dirty=!!s && (cache.value.trim()!==s.cacheDir || model.value.trim()!==s.modelDir)
    const active=s?.phase==='downloading'||s?.phase==='cancelling'
    const locked=busy||!s||picking
    cache.disabled=model.disabled=locked||active
    button('chooseCache').disabled=button('chooseModel').disabled=locked||active||!choose
    button('saveMedia').disabled=locked||active||!dirty
    button('resetMedia').disabled=locked||active||(!cache.value && !model.value)
    const installed=s?.phase==='installed'
    const error=s?.phase==='blocked'||s?.phase==='error'
    const enabled=!!s?.enabled
    const badge=el('speechStatus')
    badge.dataset.state=error?'error':installed&&enabled||active?'on':'off'
    badge.textContent=!s?'未连接':active?s.phase==='cancelling'?'取消中':'下载中':
      installed?enabled?'已启用':'已下载':error?'需要检查':s.phase==='unknown'?'检查中':'未下载'
    const download=button('installSpeech'),toggle=button('enableSpeech')
    download.hidden=active||installed||s?.phase==='blocked'||enabled
    download.textContent=error?'重试下载':'一键下载'
    download.disabled=locked||dirty||s?.phase==='unknown'||active
    button('inspectSpeech').hidden=active||!download.hidden
    button('inspectSpeech').disabled=locked||dirty
    button('cancelSpeech').hidden=!active
    button('cancelSpeech').disabled=locked||s?.phase==='cancelling'
    toggle.textContent=enabled?'停用转录':'启用转录'
    toggle.setAttribute('aria-pressed',String(enabled))
    toggle.classList.toggle('primary',!!installed&&!enabled)
    toggle.disabled=locked||active||dirty||(!enabled&&!installed)
    el('speechProgress').hidden=!active
    const bar=el('modelProgress') as HTMLProgressElement
    const done=s?.bytes||0,total=s?.total||0
    if(total){bar.max=total;bar.value=done}else bar.removeAttribute('value')
    el('downloadSize').textContent=total?done===total?'正在校验下载文件…':
      Math.floor(done*100/total)+'% · '+(done/1e6).toFixed(1)+' / '+(total/1e6).toFixed(1)+' MB':'正在连接…'
    const note=el('speechMessage')
    note.textContent=actionError||(dirty?'请先保存位置。':s?.message||'')
    note.classList.toggle('failed',!!actionError||!dirty&&error)
    el('modelLocation').hidden=dirty||!s?.target
    el('modelTarget').textContent=dirty?'':s?.target||''
  }
  function edit(){
    editing=!!state && (cache.value!==state.cacheDir||model.value!==state.modelDir)
    actionError=''
    pathMessage('')
    render()
  }
  cache.oninput=model.oninput=edit
  for(const [id,action,input] of [['chooseCache','pickCache',cache],['chooseModel','pickModel',model]] as const){
    button(id).onclick=async()=>{
      if(!choose || picking)return
      picking=true
      render()
      try{
        const path=await choose(action)
        if(path){input.value=path;edit()}
      }catch{pathMessage('无法选择文件夹，请手动填写本地目录。',true)}
      finally{picking=false;render()}
    }
  }
  button('resetMedia').onclick=()=>{
    cache.value=model.value=''
    edit()
    if(editing)pathMessage('点击「保存位置」恢复默认目录。')
  }
  el('mediaForm').onsubmit=event=>{
    event.preventDefault()
    if(button('saveMedia').disabled)return
    actionError=''
    invoke('mediaSave',{cacheDir:cache.value.trim(),modelDir:model.value.trim()},()=>{
      editing=false
      pathMessage('已保存，将用于新任务。')
    },message=>pathMessage(message,true))
  }
  function action(name:string,args:Record<string,unknown>={}){
    actionError=''
    invoke(name,args,()=>{},message=>{actionError=message})
  }
  const inspect=()=>action('mediaInspect')
  button('installSpeech').onclick=()=>action('mediaInstall')
  button('cancelSpeech').onclick=()=>action('mediaCancel')
  button('enableSpeech').onclick=()=>action('mediaToggle',{enabled:!state?.enabled})
  button('inspectSpeech').onclick=inspect
  function select(video:boolean){
    el('generalView').hidden=video
    el('mediaView').hidden=!video
    button('generalSettings').setAttribute('aria-pressed',String(!video))
    button('mediaSettings').setAttribute('aria-pressed',String(video))
    if(video)inspect()
  }
  button('generalSettings').onclick=()=>select(false)
  button('mediaSettings').onclick=()=>select(true)
  return {
    refresh(){if(!el('mediaView').hidden)inspect()},
    update(s:MediaPanel|undefined,pending:boolean){state=s;busy=pending;render()}
  }
}
