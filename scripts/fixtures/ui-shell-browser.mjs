// Rendered shell/JSON behavior against a synthetic host, with real module/CSS requests.
// Starts and closes its own loopback-only server. No provider, credential or real PTY is used.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright';

const root=fileURLToPath(new URL('../../',import.meta.url));
const output=path.resolve(process.argv[2]||'build/ui-shell-browser');
await mkdir(output,{recursive:true});
const requested=[];
const server=createServer(async(req,res)=>{
  try {
    const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
    if(pathname==='/favicon.ico'){res.writeHead(204);res.end();return;}
    const aliases={'/ui/xterm.js':'dist/vendor/xterm.js','/ui/xterm.css':'dist/vendor/xterm.css'};
    const name=aliases[pathname]||pathname.slice(1);
    const file=path.resolve(root,name);
    if(!file.startsWith(root)){res.writeHead(403);res.end();return;}
    requested.push(pathname);
    res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.json')?'application/json':'text/html');
    res.end(await readFile(file));
  }catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const browsers=process.env.UI_SHELL_ENGINES?.split(',')||['chromium','webkit'];
const report={kind:'browser with synthetic host; no native/device/provider acceptance',platform:process.platform,results:[]};
const definition=JSON.parse(await readFile(path.join(root,'dist/tools/meeting-notes/tool.json'),'utf8'));
// A host that reports the rail, as src-tauri/src/rail.rs does, and resizes nothing: the
// viewport stands in for the window the host would resize.
const railHost=()=>{
  const host={presentation:'rail',shown:true,expanded:false,held:false,wide:false,edge:'right',hover:true};
  const invoke=window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke=async(command,payload)=>{
    const {requestId,method,params}=payload.message;
    if(method==='rail.status')return {requestId,result:{...host}};
    if(method==='rail.set'){Object.assign(host,params);if('expanded' in params)host.held=params.expanded;window.__fixture__.calls.push({method,params});return {requestId,result:{...host}};}
    return invoke(command,payload);
  };
  window.__rail__={host,peek:()=>{host.expanded=true;host.held=false;window.__fixture__.emit({event:'rail.changed',status:{...host}});},close:()=>{host.expanded=false;host.held=false;window.__fixture__.emit({event:'rail.changed',status:{...host}});}};
};
// The first view at startup is Today (#77); holding or failing its module holds or fails the first view.
const FIRST_VIEW='**/ui/widgets/today.js';
try {
  for(const name of browsers) {
    const browser=await ({chromium,webkit})[name].launch({headless:process.env.UI_SHELL_HEADLESS!=='0'});
    const context=await browser.newContext({viewport:{width:1090,height:700}});
    await context.route('**/*',route=>route.request().url().startsWith(origin)?route.continue():route.abort());
    await context.addInitScript(()=>{
      const settings=JSON.parse(sessionStorage.getItem('fixture.settings')||'{}');
      const states=JSON.parse(sessionStorage.getItem('fixture.states')||'{}');
      const calls=[];let noteReply,releaseOpen;
      const listeners=[],savedItems=[];
      window.__fixture__={auth:{authenticated:false,busy:false,message:'',name:'',email:''},refuseSignIn:false,settings,states,calls,holdNotes:false,holdOpen:false,releaseNote:()=>noteReply?.(),releaseOpen:()=>releaseOpen?.(),emit:payload=>{for(const handler of listeners)handler({payload});}};
      window.__OPEN_SESAME_NATIVE__=true;
      window.__TAURI__={event:{listen:async(name,handler)=>{listeners.push(handler);return()=>{};}},core:{Channel:class{},invoke:async(command,{message})=>{
        const {requestId,method,params}=message;calls.push({method,params:{...params,channel:undefined}});
        if(window.__fixture__.holdAuth === method) {
          await new Promise(resolve=>{window.__fixture__.releaseAuth=resolve;});
        }
        let result;
        if(method==='system.info')result={available:true,platform:'darwin',authenticated:false};
        // The host settings of #71 and #72, in the shapes src-tauri/src/summon.rs and auth.rs answer.
        // auth.signIn only changes this synthetic status (or refuses); nothing opens a browser or a network.
        else if(method==='auth.status')result={...window.__fixture__.auth};
        else if(method==='auth.signIn') {
          if(window.__fixture__.refuseSignIn)return {requestId,error:'Sign-in is not set up in this build.'};
          window.__fixture__.auth={...window.__fixture__.auth,busy:true,message:'Finish signing in in your browser.'};result=true;
        }
        else if(method==='auth.cancel' || method==='auth.signOut') {
          window.__fixture__.auth={authenticated:false,busy:false,message:'',name:'',email:''};
          result=true;
        }
        else if(method==='summon.status')result={session:'macos',shortcut:'Control+Alt+Shift+Space',defaultShortcut:'Control+Alt+Shift+Space',registered:true,message:'',toggleCommand:'open-sesame --toggle',hideOnBlur:false};
        else if(method==='settings.all')result={settings};
        else if(method==='widgets.list')result={widgets:states};
        else if(method==='settings.set'){settings[params.key]=params.value;sessionStorage.setItem('fixture.settings',JSON.stringify(settings));result={saved:true};}
        else if(method==='widgets.set'){states[params.id]=params.state;sessionStorage.setItem('fixture.states',JSON.stringify(states));result={saved:true};}
        else if(method==='items.save') {
          if(window.__fixture__.holdNotes)await new Promise(resolve=>noteReply=resolve);
          if(window.__fixture__.failNote)return {requestId,error:'The note could not be saved.'};
          result={item:{id:params.item.id}};savedItems.push({...params.item,id:params.item.id||`fixture-${savedItems.length}`});
        } else if(method==='terminal.open') {
          if(window.__fixture__.holdOpen)await new Promise(resolve=>releaseOpen=resolve);
          result={id:params.id,pid:0,machine:'fixture'};
        }
        // Only a page started with a development self-test asks storage for the items it saved.
        else if(method==='items.list'&&window.__OPEN_SESAME_SELFTEST__)result={items:savedItems};
        else result=true;
        return {requestId,result};
      }}};
    });
    const page=await context.newPage();
    const errors=[],events=[];page.on('pageerror',e=>errors.push(e.message));
    for(const event of ['load','domcontentloaded','crash'])page.on(event,()=>events.push({event,time:Date.now()}));
    page.on('requestfailed',request=>events.push({event:'requestfailed',url:request.url(),error:request.failure()}));
    const requests=[];page.on('request',req=>requests.push(new URL(req.url()).pathname));
    const step=async(label,action)=>{await action();report.results.push({engine:name,label,passed:true});};
    // Settings is a sheet over the view: the switches are reached with it open, the view with it closed.
    const settingsOpen=async(target=page)=>{if(await target.locator('#widget-settings').isHidden())await target.getByRole('button',{name:'Settings',exact:true}).click();};
    const settingsClosed=async(target=page)=>{if(!await target.locator('#widget-settings').isHidden())await target.keyboard.press('Escape');};
    try {
      await page.goto(origin+'/ui/index.html');
      await page.locator('[data-ready="true"]').waitFor();
      await step('startup loads only shell and last view',async()=>{
        assert(await page.locator('[data-widget-view="today"]').isVisible());
        for(const part of ['shells.js','shells.css','terminal.js','xterm.js','xterm.css','declarative.js','definitions.js'])assert(!requests.some(r=>r.endsWith('/'+part)),part+' must not load');
        assert.deepEqual(await page.evaluate(()=>Object.keys(window).filter(k=>k.startsWith('OpenSesame'))),[]);
        // The account and shortcut of #72 and #71 sit outside every widget, in the Settings sheet,
        // and answer at start whether or not the sheet is open.
        assert(await page.locator('#widget-settings').isHidden(),'Settings start closed');
        await page.getByRole('button',{name:'Settings',exact:true}).click();
        await page.locator('[data-account]').getByText('Not signed in').waitFor();
        assert.equal(await page.locator('#summon-shortcut').inputValue(),'Control+Alt+Shift+Space');
        assert(await page.locator('[data-summon-blur]').isVisible());
        assert.equal(await page.locator('[data-view-host] [data-account], [data-view-host] [data-summon]').count(),0,'host settings are not inside a widget view');
        // Restoring the saved state is not a change: a clean start with no action writes nothing.
        assert.deepEqual(await page.evaluate(()=>window.__fixture__.calls.filter(c=>c.method==='widgets.set'||c.method==='settings.set')),[],'startup writes no preference');
        const trace=await page.evaluate(()=>({paint:performance.getEntriesByType('paint').map(x=>({name:x.name,time:x.startTime})),resources:performance.getEntriesByType('resource').map(x=>({name:x.name,start:x.startTime,duration:x.duration,bytes:x.transferSize}))}));
        await writeFile(path.join(output,`${name}-startup.json`),JSON.stringify({requests:[...requests],...trace},null,2));
      });
      await step('the status line follows a sign-in change from the host',async()=>{
        const status=page.locator('[data-status]'),account=page.locator('[data-account]');
        assert.equal(await status.textContent(),'Connected · Local workspace');
        const changed=authenticated=>page.evaluate(authenticated=>window.__fixture__.emit({event:'auth.changed',status:{authenticated,busy:false,message:'',name:'',email:authenticated?'person@example.com':''}}),authenticated);
        await changed(true);
        await account.getByText('Signed in as person@example.com').waitFor();
        assert.equal(await status.textContent(),'Connected · Signed in','the bar agrees with the account control');
        await changed(false);
        await account.getByText('Not signed in').waitFor();
        assert.equal(await status.textContent(),'Connected · Local workspace');
        // The sheet covers the view while it is open and gives it back when it closes.
        await page.keyboard.press('Escape');
        assert(await page.locator('#widget-settings').isHidden());
        assert(await page.locator('[data-widget-view="today"]').isVisible());
      });
      await step('the account control keeps the keyboard through sign-in and announces a refusal',async()=>{
        await settingsOpen();
        const account=page.locator('[data-account]'),detail=account.locator('[data-account-detail]');
        const focused=()=>page.evaluate(()=>{const e=document.activeElement;return e===document.body?'BODY':e?.textContent.trim()||e?.tagName;});
        // Hold each host reply until a second keyboard activation has had a chance to run.
        const activateOnce=async(method,label)=>{
          const button=account.getByRole('button',{name:label,exact:true});
          const calls=()=>page.evaluate(method=>window.__fixture__.calls.filter(call=>call.method===method).length,method);
          const before=await calls();
          assert.equal(await focused(),label);
          await page.evaluate(method=>{window.__fixture__.holdAuth=method;},method);
          await page.keyboard.press('Enter');
          await page.waitForFunction(()=>typeof window.__fixture__.releaseAuth==='function');
          assert.equal(await button.getAttribute('aria-disabled'),'true');
          assert.equal(await focused(),label);
          await page.keyboard.press('Enter');
          assert.equal(await calls(),before+1,method+' sends one request');
          await page.evaluate(()=>{
            const fixture=window.__fixture__;
            fixture.holdAuth=null;
            fixture.releaseAuth();
            delete fixture.releaseAuth;
          });
          await page.waitForFunction(()=>!document.querySelector('[data-account] [aria-disabled="true"]'));
        };
        const signedIn=()=>page.evaluate(()=>{
          const status={authenticated:true,busy:false,message:'',name:'',email:'person@example.com'};
          window.__fixture__.auth=status;
          window.__fixture__.emit({event:'auth.changed',status});
        });
        assert.equal(await detail.getAttribute('role'),'status');
        await page.evaluate(()=>{window.__fixture__.refuseSignIn=true;});
        await account.getByRole('button',{name:'Sign in',exact:true}).focus();
        await activateOnce('auth.signIn','Sign in');
        await detail.getByText('Sign-in is not set up in this build.').waitFor();
        assert.equal(await detail.getAttribute('role'),'alert');
        await page.evaluate(()=>{window.__fixture__.refuseSignIn=false;});
        await activateOnce('auth.signIn','Sign in');
        assert.equal(await detail.getAttribute('role'),'status');
        await activateOnce('auth.cancel','Cancel sign-in');
        await activateOnce('auth.signIn','Sign in');
        assert.equal(await focused(),'Cancel sign-in');
        await signedIn();
        await activateOnce('auth.signOut','Sign out');
        await account.getByText('Not signed in').waitFor();
        assert.equal(await focused(),'Sign in');
        const outside=page.locator('[data-summon-blur]');
        await outside.focus();
        await signedIn();
        await account.getByText('Signed in as person@example.com').waitFor();
        assert(await outside.evaluate(node=>document.activeElement===node),'a background account change preserves focus elsewhere');
        await settingsClosed();
        assert(await page.locator('#widget-settings').isHidden());
      });
      await step('off widget command is discoverable without import',async()=>{
        await page.getByRole('button',{name:'Commands',exact:true}).click();
        await page.locator('[data-command-query]').fill('GitHub');
        assert(await page.locator('[data-command="github.open"]').isVisible());
        assert(!requests.some(r=>r.includes('github.js')));
        await page.locator('[data-command-query]').press('Enter');
        await page.locator('[data-widget-view="github"]').waitFor({state:'visible'});
      });
      await step('Shells code and CSS load on selection; new pane and off cleanup',async()=>{
        await page.locator('[data-view="shells"]').click();
        await page.locator('[data-widget-view="shells"]').waitFor({state:'visible'});
        assert(requests.some(r=>r.endsWith('/shells.js')));assert(requests.some(r=>r.endsWith('/shells.css')));
        await page.getByRole('button',{name:'New shell',exact:true}).click();
        await page.locator('.xterm').waitFor();
        await page.getByRole('button',{name:'Settings',exact:true}).click();
        await page.locator('[data-widget="shells"]').uncheck();
        await page.locator('[data-widget-view="shells"]').waitFor({state:'detached'});
        await page.waitForFunction(()=>window.__fixture__.calls.some(c=>c.method==='terminal.close'));
        assert.equal(await page.locator('link[data-widget-style*="shells"]').count(),0);
      });
      await step('repeated terminal toggles leave no pane or stylesheet behind',async()=>{
        for(let i=0;i<12;i++) {
          await settingsOpen();
          await page.locator('[data-widget="shells"]').check();
          await page.locator('[data-launch]').waitFor();
          await settingsClosed();
          await page.getByRole('button',{name:'New shell',exact:true}).click();
          await page.locator('.xterm').waitFor();
          if(i===0) {
            const geometry=await page.locator('.panes').boundingBox();
            assert(geometry.height>100,'Terminal keeps a usable viewport');
            await page.screenshot({path:path.join(output,`${name}-terminal.png`),fullPage:true});
          }
          await settingsOpen();
          await page.locator('[data-widget="shells"]').uncheck();
          await page.locator('[data-widget-view="shells"]').waitFor({state:'detached'});
        }
        await page.waitForFunction(()=>window.__fixture__.calls.filter(c=>c.method==='terminal.open').length===window.__fixture__.calls.filter(c=>c.method==='terminal.close').length);
        assert.equal(await page.locator('.xterm,link[data-widget-style*="shells"]').count(),0);
      });
      await step('Shells fits the narrow column, fills its height and works from the keyboard',async()=>{
        // A 56 px strip and the 400 px panel (docs/companion-rail.md): Shells must fit the
        // narrow column as well as the wide one (issues #190 to #196).
        await page.setViewportSize({width:456,height:900});
        await settingsOpen();
        await page.locator('[data-widget="shells"]').check();
        await page.locator('[data-launch]').waitFor();
        await settingsClosed();
        const view=page.locator('[data-widget-view="shells"]');
        const newShell=view.getByRole('button',{name:'New shell',exact:true});
        for(let n=1;n<=3;n++){await newShell.click();await page.waitForFunction(n=>document.querySelectorAll('.pane .xterm').length===n,n);}
        const shown=view.locator('.pane:not([hidden]) .xterm');
        await shown.click();
        await view.locator('.pane:not([hidden]) .xterm.focus').waitFor();
        // Shift+Tab goes to the shell and the keyboard stays in it, as Tab does (review of #211).
        const inputs=()=>page.evaluate(()=>window.__fixture__.calls.filter(c=>c.method==='terminal.input').map(c=>c.params.data));
        const before=(await inputs()).length;
        for(const key of ['Shift+Tab','Tab']){
          await page.keyboard.press(key);
          assert(await page.evaluate(()=>Boolean(document.activeElement?.closest('.pane:not([hidden]) .xterm'))),`${key} keeps the keyboard in the terminal`);
        }
        await page.waitForFunction(before=>window.__fixture__.calls.filter(c=>c.method==='terminal.input').length>=before+2,before);
        assert.deepEqual((await inputs()).slice(before),['\u001b[Z','\t'],'and both reach the shell');
        await page.screenshot({path:path.join(output,`${name}-shells-narrow.png`)});
        // #190: the emulator marks itself `focus`; the Focus view's rule must not reach it.
        assert.deepEqual(await shown.evaluate(node=>{const style=getComputedStyle(node);return [style.textAlign==='center',style.paddingTop];}),[false,'0px'],'a focused terminal is not centred or pushed down');
        // #191: nothing in the column scrolls sideways, and the launch fields and the terminal are inside it.
        const fit=await view.evaluate(node=>{
          const right=node.getBoundingClientRect().right,wide=[];
          for(let at=node.querySelector('.panes');at;at=at.parentElement)if(at.scrollWidth>at.clientWidth)wide.push(`${at.className||at.tagName} ${at.scrollWidth}>${at.clientWidth}`);
          const past=['[name="cwd"]','[name="host"]','[name="user"]','.panes','.pane:not([hidden]) .xterm-screen'].filter(selector=>node.querySelector(selector).getBoundingClientRect().right>right+0.5);
          return {wide,past};
        });
        assert.deepEqual(fit,{wide:[],past:[]},'Shells fits the 400 px panel');
        // #192: the panes take the last row whether or not the notice is shown.
        const rows=()=>view.evaluate(node=>{const all=node.querySelector('.terminals').getBoundingClientRect(),panes=node.querySelector('.panes').getBoundingClientRect();return {gap:Math.round(all.bottom-panes.bottom),height:panes.height};});
        const quiet=await rows();
        assert.equal(quiet.gap,0,'the panes reach the bottom of the view');
        await view.evaluate(node=>{const notice=node.querySelector('[data-notice]');notice.textContent='Fixture notice';notice.hidden=false;});
        const noted=await rows();
        assert.equal(noted.gap,0,'and still do with a notice above them');
        assert(noted.height<quiet.height,'the notice takes its room from the panes');
        await view.evaluate(node=>{const notice=node.querySelector('[data-notice]');notice.textContent='';notice.hidden=true;});
        // #196: the emulator keeps an accessibility tree and a live region for screen readers.
        assert.equal(await shown.locator('.xterm-accessibility-tree').count(),1,'the terminal has its accessibility tree');
        assert.equal(await shown.locator('[aria-live]').count(),1,'and a live region');
        assert.equal(await shown.locator('.xterm-helper-textarea').getAttribute('writingsuggestions'),'false','and its input field offers no writing suggestions, which resend typed text in WKWebView');
        // #193: the tabs are one stop in the tab order and the arrows, Home and End move along them.
        const tab=n=>view.getByRole('tab',{name:`Shell ${n}`,exact:true});
        const selected=()=>view.evaluate(node=>{const active=document.activeElement;return {selected:node.querySelector('[role="tab"][aria-selected="true"]')?.textContent,focused:active?.getAttribute('role')==='tab'?active.textContent:active?.tagName};});
        await tab(3).focus();
        for(const [key,expected] of [['ArrowLeft','Shell 2'],['Home','Shell 1'],['End','Shell 3'],['ArrowRight','Shell 1']]) {
          await page.keyboard.press(key);
          assert.deepEqual(await selected(),{selected:expected,focused:expected},`${key} selects and focuses ${expected}`);
        }
        assert.deepEqual(await view.evaluate(node=>[...node.querySelectorAll('[role="tab"]')].map(tab=>{const panel=document.getElementById(tab.getAttribute('aria-controls'));return [panel?.getAttribute('role'),panel?.getAttribute('aria-labelledby')===tab.id];})),[['tabpanel',true],['tabpanel',true],['tabpanel',true]],'each tab names its panel and each panel is labelled by its tab');
        assert.deepEqual(await view.evaluate(node=>[...node.querySelectorAll('[role="tablist"] :is(button,a,input,[tabindex]):not([role="tab"])')].filter(other=>other.tabIndex>=0||other.getAttribute('aria-hidden')!=='true').length),0,'nothing but tabs is in the tablist for the keyboard or a screen reader');
        await newShell.focus();
        await page.keyboard.press('Tab');
        assert.deepEqual(await selected(),{selected:'Shell 1',focused:'Shell 1'},'Tab from New shell reaches the shown tab');
        // #194: the focus ring of a tab is drawn in full, not clipped by the tab around it.
        await page.screenshot({path:path.join(output,`${name}-shells-tab-focus.png`),clip:{x:0,y:0,width:456,height:260}});
        const ring=await page.evaluate(()=>{
          const focused=document.activeElement,style=getComputedStyle(focused),width=parseFloat(style.outlineWidth),offset=parseFloat(style.outlineOffset),box=focused.getBoundingClientRect(),out=width+offset;
          const clipped=[];
          for(let at=focused.parentElement;at;at=at.parentElement){const cut=getComputedStyle(at);if(cut.overflowX==='visible'&&cut.overflowY==='visible')continue;const edge=at.getBoundingClientRect();if(box.left-out<edge.left||box.top-out<edge.top||box.right+out>edge.right||box.bottom+out>edge.bottom)clipped.push(at.className||at.tagName);}
          return {visible:focused.matches(':focus-visible')&&style.outlineStyle!=='none'&&width>=2,clipped};
        });
        assert.deepEqual(ring,{visible:true,clipped:[]},'the focused tab shows its whole ring');
        // #195: Delete closes the focused tab and gives the keyboard to its neighbour; the close
        // button gives it to the neighbour's terminal; closing the last gives it to New shell.
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('Delete');
        assert.deepEqual(await selected(),{selected:'Shell 3',focused:'Shell 3'},'Delete on a tab focuses the next tab');
        assert.equal(await view.getByRole('tab').count(),2);
        // A held key closes one shell, not each one it reaches.
        await page.evaluate(()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',repeat:true,bubbles:true,cancelable:true})));
        assert.equal(await view.getByRole('tab').count(),2,'a repeated Delete closes nothing more');
        await newShell.click();
        await page.waitForFunction(()=>document.querySelectorAll('[role="tab"]').length===3);
        await tab(3).focus();
        await page.keyboard.press('Backspace');
        assert.equal(await view.getByRole('tab').count(),2,'Backspace on a tab closes it, for the key a Mac laptop marks delete');
        await view.locator('.tab .close').nth(1).click();
        assert.equal(await view.getByRole('tab').count(),1);
        assert(await page.evaluate(()=>Boolean(document.activeElement?.closest('.pane:not([hidden])'))),'closing the shown shell focuses the next terminal');
        await view.locator('.tab .close').click();
        assert.equal(await view.getByRole('tab').count(),0);
        assert(await newShell.evaluate(node=>node===document.activeElement),'closing the last shell focuses New shell, not the page');
        await settingsOpen();
        await page.locator('[data-widget="shells"]').uncheck();
        await view.waitFor({state:'detached'});
        await page.setViewportSize({width:1090,height:700});
      });
      await step('JSON preview is isolated and install is explicit',async()=>{
        await settingsOpen();
        await page.locator('[data-widget="declarative"]').check();
        await settingsClosed();
        const host=page.locator('[data-widget-view="declarative"]');
        const before=await page.evaluate(()=>window.__fixture__.calls.filter(c=>c.method==='items.save').length);
        await host.getByLabel('Import widget JSON').setInputFiles({name:'widget.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(definition))});
        await host.getByRole('heading',{name:'Preview: '+definition.name}).waitFor();
        assert.equal(await host.locator('.json-card').count(),0);
        assert.equal(await page.evaluate(()=>window.__fixture__.calls.filter(c=>c.method==='items.save').length),before);
        await host.getByRole('button',{name:'Install widget',exact:true}).click();
        await host.locator('.json-card').waitFor();
        assert(!await host.getByText('Sample content · no action or provider is run.',{exact:true}).count());
      });
      await step('a file that is not a definition gets a plain warning and no empty preview',async()=>{
        const host=page.locator('[data-widget-view="declarative"]'),status=host.getByRole('status'),preview=host.locator(':scope > section');
        const colour=locator=>locator.evaluate(e=>getComputedStyle(e).color);
        await host.getByLabel('Import widget JSON').setInputFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('hello')});
        await status.filter({hasText:'This file is not JSON. Choose a widget definition file (.json).'}).waitFor();
        assert.equal(await status.textContent(),'This file is not JSON. Choose a widget definition file (.json).','the engine\'s parser text is not shown');
        assert.equal(await status.getAttribute('data-tone'),'warn');
        assert.notEqual(await colour(status),await colour(host.getByText('Import a widget definition',{exact:false})),'a warning is not drawn in the muted colour');
        assert(await preview.isHidden(),'the empty preview draws no box');
        await host.getByLabel('Import widget JSON').setInputFiles({name:'partial.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({name:definition.name}))});
        await status.filter({hasText:'This definition cannot be installed:'}).waitFor();
        assert((await status.textContent()).startsWith('This definition cannot be installed: '),'the field list follows a sentence');
        assert.equal(await status.getAttribute('data-tone'),'warn');
        assert(await preview.isHidden());
        // A definition that can be installed clears the warning.
        await host.getByLabel('Import widget JSON').setInputFiles({name:'widget.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(definition))});
        await status.filter({hasText:'Review the sample'}).waitFor();
        assert.equal(await status.getAttribute('data-tone'),null);
        assert(await preview.isVisible());
        await host.getByRole('button',{name:'Dismiss preview',exact:true}).click();
      });
      await step('unknown code is rejected and markup is rendered as text',async()=>{
        const host=page.locator('[data-widget-view="declarative"]');
        await host.getByLabel('Import widget JSON').setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({...definition,script:'./evil.js'}))});
        await host.getByRole('status').filter({hasText:'Unknown field'}).waitFor();
        assert.equal(await host.getByRole('button',{name:'Install widget',exact:true}).count(),0);
        const unsafe={...definition,name:'<img src=x onerror=alert(1)>',components:[{type:'text',label:'Literal',text:'<script>bad()</script>'}]};
        await host.getByLabel('Import widget JSON').setInputFiles({name:'literal.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(unsafe))});
        await host.getByText('<script>bad()</script>',{exact:true}).waitFor();
        assert.equal(await host.locator('img,script,iframe').count(),0);
        await host.getByRole('button',{name:'Dismiss preview',exact:true}).click();
      });
      await step('failed note retains draft; off removes inner widget surface',async()=>{
        const host=page.locator('[data-widget-view="declarative"]');
        const input=host.locator('.json-card textarea').first();
        await input.fill('A draft retained after a failed save.');
        await page.evaluate(()=>window.__fixture__.failNote=true);
        await host.getByRole('button',{name:definition.actions.find(a=>a.operation==='note.save').label,exact:true}).click();
        await host.getByRole('status').filter({hasText:'could not be saved'}).waitFor();
        assert.equal(await input.inputValue(),'A draft retained after a failed save.');
        await host.getByRole('button',{name:'Turn off',exact:true}).click();
        await host.locator('[data-json-surface]').waitFor({state:'detached'});
        await host.getByRole('button',{name:'Turn on',exact:true}).click();
        assert.equal(await host.locator('textarea').first().inputValue(),'A draft retained after a failed save.');
      });
      await step('turning off retires a delayed failed action',async()=>{
        const host=page.locator('[data-widget-view="declarative"]');
        await host.getByRole('button',{name:'Save configuration',exact:true}).click();
        await host.getByRole('status').filter({hasText:'Configuration saved.'}).waitFor();
        const before=await page.evaluate(()=>window.__fixture__.calls.filter(c=>c.method==='items.save').length);
        await page.evaluate(()=>{window.__fixture__.holdNotes=true;window.__fixture__.failNote=true;});
        await host.getByRole('button',{name:'Save note',exact:true}).click();
        await page.waitForFunction(count=>window.__fixture__.calls.filter(c=>c.method==='items.save').length>count,before);
        await host.getByRole('button',{name:'Turn off',exact:true}).click();
        await host.locator('[data-json-surface]').waitFor({state:'detached'});
        const beforeReply=await host.getByRole('status').textContent();
        await page.evaluate(()=>window.__fixture__.releaseNote());
        await page.waitForTimeout(100);
        assert.equal(await host.getByRole('status').textContent(),beforeReply,'A retired action must not report its late error');
      });
      await step('install, remove, keep and removal each leave the keyboard on the next control',async()=>{
        const host=page.locator('[data-widget-view="declarative"]');
        const focused=()=>page.evaluate(()=>{const e=document.activeElement;return {tag:e.tagName,text:e.textContent.trim(),label:e.getAttribute('aria-label'),card:e.closest('.json-card')?.dataset.instance||null};});
        const cards=await host.locator('.json-card').count();
        await host.getByLabel('Import widget JSON').setInputFiles({name:'widget.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(definition))});
        await host.getByRole('button',{name:'Install widget',exact:true}).click();
        await host.locator('.json-card').nth(cards).waitFor();
        const card=host.locator('.json-card').nth(cards),id=await card.getAttribute('data-instance');
        const installed=await focused();
        assert.equal(installed.card,id,'after install the keyboard is in the new card');
        assert.equal(installed.tag,'BUTTON');
        await card.getByRole('button',{name:'Remove widget',exact:true}).click();
        assert.deepEqual(await focused(),{tag:'BUTTON',text:'Confirm removal',label:null,card:id},'Remove widget moves to Confirm removal');
        await card.getByRole('button',{name:'Keep widget',exact:true}).click();
        assert.deepEqual(await focused(),{tag:'BUTTON',text:'Remove widget',label:null,card:id},'Keep widget goes back to Remove widget');
        await page.keyboard.press('Enter');
        assert.equal((await focused()).text,'Confirm removal');
        await page.keyboard.press('Enter');
        await host.getByRole('status').filter({hasText:'Widget removed.'}).waitFor();
        assert.equal(await host.locator(`.json-card[data-instance="${id}"]`).count(),0);
        const removed=await focused();
        assert.equal(removed.label,'Import widget JSON','after removal the keyboard is on the file input');
      });
      await step('a card\'s own buttons keep the keyboard while they work and after the card is drawn again (#199)',async()=>{
        const host=page.locator('[data-widget-view="declarative"]');
        const focused=()=>page.evaluate(()=>{const e=document.activeElement;return {text:e.textContent.trim(),card:e.closest('.json-card')?.dataset.instance||null};});
        const cards=await host.locator('.json-card').count();
        await host.getByLabel('Import widget JSON').setInputFiles({name:'widget.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(definition))});
        await host.getByRole('button',{name:'Install widget',exact:true}).click();
        const card=host.locator('.json-card').nth(cards);await card.waitFor();
        const id=await card.getAttribute('data-instance');
        const press=async(name,said)=>{
          await card.getByRole('button',{name,exact:true}).focus();
          await page.keyboard.press('Enter');
          if(said)await host.getByRole('status').filter({hasText:said}).waitFor();
        };
        await press('Save configuration','Configuration saved.');
        assert.deepEqual(await focused(),{text:'Save configuration',card:id},'Save configuration keeps the keyboard');
        await press('Turn off');
        await card.getByRole('button',{name:'Turn on',exact:true}).waitFor();
        await page.waitForFunction(()=>document.activeElement!==document.body).catch(()=>{});
        assert.deepEqual(await focused(),{text:'Turn on',card:id},'Turn off hands the keyboard to Turn on');
        await page.keyboard.press('Enter');
        await card.getByRole('button',{name:'Turn off',exact:true}).waitFor();
        await page.waitForFunction(()=>document.activeElement!==document.body).catch(()=>{});
        assert.deepEqual(await focused(),{text:'Turn off',card:id},'Turn on hands the keyboard to Turn off');
        await card.getByRole('button',{name:'Remove widget',exact:true}).click();
        await card.getByRole('button',{name:'Confirm removal',exact:true}).click();
        await host.getByRole('status').filter({hasText:'Widget removed.'}).waitFor();
        assert.equal(await host.locator('.json-card').count(),cards);
      });
      await step('a view names itself once, in the bar, and a pending view says what to do (#201)',async()=>{
        // The bar's h1 names the view; the view's own h2 stays for assistive technology but is not drawn.
        const drawn=locator=>locator.evaluate(e=>{const r=e.getBoundingClientRect();return r.width>1&&r.height>1;});
        const json=page.locator('[data-widget-view="declarative"] > h2');
        assert.equal(await json.textContent(),'JSON widgets');
        assert.equal(await drawn(json),false,'the JSON widgets view does not draw its title again');
        await page.locator('[data-view="agents"]').click();
        const agents=page.locator('[data-widget-view="agents"]');
        await agents.locator('p').waitFor();
        assert.equal(await page.locator('.bar-title h1').textContent(),'Agents');
        assert(await drawn(page.locator('.bar-title h1')),'the bar names the view');
        assert.equal(await agents.locator('h2').textContent(),'Agents','the heading is still there to be read');
        assert.equal(await drawn(agents.locator('h2')),false,'the pending view does not draw its title again');
        assert.equal(await agents.locator('p').textContent(),'Agents is coming in a later version. Turn it off in Settings to hide it from the rail.');
      });
      await step('last view and installed command survive reload without JSON code loading',async()=>{
        await page.locator('[data-view="today"]').click();
        await page.waitForFunction(()=>window.__fixture__.settings['shell.lastView']==='today');
        requests.length=0;
        await page.reload();await page.locator('[data-ready="true"]').waitFor();
        assert(!requests.some(r=>r.endsWith('/declarative.js')||r.endsWith('/definitions.js')));
        await page.getByRole('button',{name:'Commands',exact:true}).click();
        await page.locator('[data-command-query]').fill(definition.name);
        assert(await page.locator('[data-command^="json."]').isVisible());
        await page.locator('[data-command-query]').press('Escape');
      });
      await step('keyboard palette stays reachable; narrow layout fits',async()=>{
        await page.setViewportSize({width:390,height:844});
        await page.getByRole('button',{name:'Commands',exact:true}).click();
        await page.locator('[data-command-query]').fill('new shell');
        await page.locator('[data-command-query]').press('ArrowDown');
        assert.equal(await page.locator('[data-command="shells.new"]').evaluate(e=>e===document.activeElement),true);
        await page.keyboard.press('Escape');
        assert.equal(await page.getByRole('button',{name:'Commands',exact:true}).evaluate(e=>e===document.activeElement),true);
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.screenshot({path:path.join(output,`${name}-narrow.png`),fullPage:true});
        await page.setViewportSize({width:1090,height:700});
        await page.screenshot({path:path.join(output,`${name}-desktop.png`),fullPage:true});
      });
      // An engine without `inert` (older WebKitGTK) keeps the palette's own Tab wrap (issue #174).
      await step('without inert, Tab stays inside the open palette',async()=>{
        const old=await context.newPage();
        try {
          await old.addInitScript(()=>{delete HTMLElement.prototype.inert;});
          await old.goto(origin+'/ui/index.html');
          await old.locator('[data-ready="true"]').waitFor();
          assert.equal(await old.evaluate(()=>'inert' in HTMLElement.prototype),false);
          await old.getByRole('button',{name:'Commands',exact:true}).click();
          const query=old.locator('[data-command-query]'),close=old.getByRole('button',{name:'Close commands',exact:true});
          await query.focus();
          await old.keyboard.press('Shift+Tab');
          assert.equal(await close.evaluate(node=>node===document.activeElement),true,'Shift+Tab from the search wraps to Close commands');
          await old.keyboard.press('Tab');
          assert.equal(await query.evaluate(node=>node===document.activeElement),true,'Tab from Close commands wraps to the search');
          await old.keyboard.press('Escape');
        }finally{await old.close();}
      });
      await step('turning each widget on and off adds no global',async()=>{
        // Baseline: the same browser and the same injected fixture host, on a document with no
        // script of the app. The only key a widget may add is the vendored terminal bundle's
        // hand-over object, and only after that bundle has been loaded for a pane.
        const blank=await context.newPage();
        let defaults;
        try {await blank.goto(origin+'/README.md');defaults=new Set(await blank.evaluate(()=>Reflect.ownKeys(window).map(String)));}
        finally{await blank.close();}
        // Own keys, so a non-enumerable define or a symbol counts as well as a plain assignment.
        const added=async()=>(await page.evaluate(()=>Reflect.ownKeys(window).map(String))).filter(key=>!defaults.has(key)).sort();
        const allowed=()=>requests.some(r=>r.endsWith('/xterm.js'))?['OpenSesameXterm']:[];
        assert.deepEqual(await added(),allowed(),'the shell and the widgets loaded so far add no other global');
        const ids=await page.evaluate(async()=>(await import(location.origin+'/ui/manifest.js')).widgets.map(widget=>widget.id));
        await settingsOpen();
        const wasOn=new Map();
        for(const id of ids) {
          const box=page.locator(`[data-widget="${id}"]`),view=page.locator(`[data-widget-view="${id}"]`);
          wasOn.set(id,await box.isChecked());
          if(wasOn.get(id)){await box.uncheck();await view.waitFor({state:'detached'});}
          await box.check();await view.waitFor({state:'visible'});
          if(id==='shells'){await settingsClosed();await view.getByRole('button',{name:'New shell',exact:true}).click();await view.locator('.xterm').waitFor();await settingsOpen();}
          assert.deepEqual(await added(),allowed(),`turning ${id} on adds no global`);
          await box.uncheck();await view.waitFor({state:'detached'});
          assert.deepEqual(await added(),allowed(),`turning ${id} off leaves no global`);
        }
        for(const [id,on] of wasOn)if(on)await page.locator(`[data-widget="${id}"]`).check();
        await settingsClosed();
      });
      await step('a switch turned while the first view loads is saved',async()=>{
        const loading=await context.newPage();
        try {
          let release;const held=new Promise(resolve=>release=resolve);
          await loading.route(FIRST_VIEW,async route=>{await held;await route.continue();});
          // WebKit holds the load event while the first view's import is pending; the page is ready to use before it.
          await loading.goto(origin+'/ui/index.html',{waitUntil:'domcontentloaded'});
          await loading.locator('[data-widget="reader"]:not([disabled])').waitFor({state:'attached'});
          assert.notEqual(await loading.locator('.shell').getAttribute('data-ready'),'true','the first view is still loading');
          await loading.getByRole('button',{name:'Settings',exact:true}).click();
          await loading.locator('[data-widget="reader"]').check();
          release();
          await loading.locator('[data-ready="true"]').waitFor();
          await loading.waitForFunction(()=>window.__fixture__.states.reader==='active',null,{timeout:3000});
          await loading.waitForFunction(()=>window.__fixture__.settings['shell.lastView']==='reader',null,{timeout:3000});
        }finally{await loading.close();}
      });
      await step('the runtime self-test of #105 runs through the bridge without opening a widget',async()=>{
        const runner=await context.newPage();
        try {
          // As src-tauri/src/window.rs defines it in a development build started with OPEN_SESAME_SELFTEST.
          await runner.addInitScript(()=>Object.defineProperty(window,'__OPEN_SESAME_SELFTEST__',{value:Object.freeze({kind:'runtime',phase:'save',text:'Fixture runtime qualification'})}));
          // The first view never finishes loading: the qualification must not wait for it.
          await runner.route(FIRST_VIEW,()=>{});
          // WebKit holds the load event while the first view's import is pending; the page is ready to use before it.
          await runner.goto(origin+'/ui/index.html',{waitUntil:'domcontentloaded'});
          const result=runner.locator('[data-runtime-result]');
          await runner.locator('[data-runtime-result]:not([data-runtime-result="pending"])').waitFor({timeout:10000});
          assert.equal(await result.getAttribute('data-runtime-result'),'passed',await result.textContent());
          assert.notEqual(await runner.locator('.shell').getAttribute('data-ready'),'true','the first view is still loading');
          const calls=await runner.evaluate(()=>window.__fixture__.calls.map(c=>c.method));
          assert(calls.includes('items.save')&&calls.includes('items.list'),'the self-test saved and listed through the bridge');
          assert(!calls.some(m=>m==='widgets.set'||m==='settings.set'),'the runtime self-test changes no preference');
          assert(!calls.includes('terminal.open'),'the runtime self-test opens no pane');
        }finally{await runner.close();}
      });
      await step('the rail: strip alone when closed, buttons in place when the panel opens, host-led state',async()=>{
        // A host that reports the rail, as src-tauri/src/rail.rs does, and resizes nothing: the
        // viewport stands in for the window the host would resize.
        const railed=await context.newPage();
        try {
          await railed.addInitScript(railHost);
          await railed.setViewportSize({width:56,height:376});
          await railed.goto(origin+'/ui/index.html');
          await railed.locator('[data-ready="true"]').waitFor();
          const shell=railed.locator('.shell'),panel=railed.locator('[data-panel]'),today=railed.locator('[data-view="today"]');
          assert.deepEqual([await shell.getAttribute('data-presentation'),await shell.getAttribute('data-rail')],['rail','collapsed']);
          assert(await panel.isHidden(),'the closed rail draws the strip alone');
          assert.equal(await panel.evaluate(node=>node.inert),true,'the closed panel is out of the tab order');
          assert(await railed.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.documentElement.scrollHeight<=innerHeight),'the strip fits the closed window');
          for(const id of ['today','projects','focus','shells','agents'])assert(await railed.locator(`[data-view="${id}"]`).isVisible(),id+' is on the strip');
          for(const name of ['Commands','Settings'])assert(await railed.getByRole('button',{name,exact:true}).isVisible());
          const closed=await today.boundingBox();
          await railed.screenshot({path:path.join(output,`${name}-rail-strip.png`)});
          // The host opens a peek: the window grows away from the edge, around the strip.
          await railed.setViewportSize({width:400,height:900});
          await railed.evaluate(()=>window.__rail__.peek());
          await panel.waitFor({state:'visible'});
          assert.equal(await shell.getAttribute('data-rail'),'expanded');
          assert.equal(await panel.evaluate(node=>node.inert),false);
          const open=await today.boundingBox();
          // Against the right edge and centred on the display: the same distance from the right
          // edge and from the middle as in the closed window.
          assert.equal(400-open.x,56-closed.x,'a strip button keeps its distance from the screen edge');
          assert.equal(open.y-900/2,closed.y-376/2,'and from the middle of the display');
          assert(await railed.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'the panel fits its width');
          await railed.screenshot({path:path.join(output,`${name}-rail-panel.png`)});
          // A click on a view asks the host to hold the panel open; the page does not decide.
          await railed.locator('[data-view="focus"]').click();
          await railed.locator('[data-widget-view="focus"]').waitFor({state:'visible'});
          await railed.waitForFunction(()=>window.__fixture__.calls.some(c=>c.method==='rail.set'&&c.params.expanded===true));
          assert.equal(await railed.locator('[data-view-title]').textContent(),'Focus');
          // Shells asks for the wide panel, and another view gives the width back.
          await railed.locator('[data-view="shells"]').click();
          await railed.waitForFunction(()=>window.__rail__.host.wide===true);
          await railed.setViewportSize({width:860,height:900});
          assert.equal(await shell.getAttribute('data-rail'),'wide');
          assert(await railed.locator('[data-wide-toggle]').isVisible());
          await railed.screenshot({path:path.join(output,`${name}-rail-wide.png`)});
          await railed.locator('[data-wide-toggle]').click();
          await railed.waitForFunction(()=>window.__rail__.host.wide===false);
          await railed.locator('[data-view="today"]').click();
          await railed.setViewportSize({width:400,height:900});
          assert(await railed.locator('[data-wide-toggle]').isHidden());
          // The left edge mirrors the layout.
          await railed.getByRole('button',{name:'Settings',exact:true}).click();
          await railed.locator('[data-rail-edge]').selectOption('left');
          await railed.waitForFunction(()=>document.querySelector('.shell').dataset.edge==='left');
          assert.equal((await today.boundingBox()).x,closed.x,'on the left edge the strip is against the left of the window');
          await railed.locator('[data-rail-edge]').selectOption('right');
          await railed.waitForFunction(()=>document.querySelector('.shell').dataset.edge==='right');
          // Escape closes the sheet first, then the panel.
          await railed.keyboard.press('Escape');
          assert(await railed.locator('#widget-settings').isHidden());
          await railed.keyboard.press('Escape');
          await railed.waitForFunction(()=>window.__rail__.host.expanded===false);
          await railed.setViewportSize({width:56,height:376});
          assert.equal(await shell.getAttribute('data-rail'),'collapsed');
          assert(await panel.isHidden());
          // The strip names the view that needs the person.
          await railed.evaluate(()=>{const started=Date.now()-900001;window.__fixture__.settings['focus.session']={version:1,durationMs:900000,startedAt:started,deadlineAt:started+900000,pausedAt:null};});
          await railed.evaluate(()=>window.__rail__.peek());
          await railed.evaluate(()=>{const host=window.__rail__.host;host.expanded=false;window.__fixture__.emit({event:'rail.changed',status:{...host}});});
          await railed.locator('[data-view="focus"][data-mark="attention"]').waitFor();
          assert.equal(await railed.locator('[data-view="focus"]').getAttribute('title'),'Focus: Session complete');
          assert.equal(await railed.locator('[data-rail-toggle]').getAttribute('data-mark'),'attention');
          await railed.screenshot({path:path.join(output,`${name}-rail-attention.png`)});
        }finally{await railed.close();}
      });
      // Rendered contrast in each scheme (#184, #185, #168): the notice's text on its wash, a field's
      // edge against the panel at rest, and placeholder text in its field. Computed colours are
      // read from the page; a translucent one is laid over what it sits on (WCAG 2.x luminance).
      await step('notice text, field edge and placeholder reach their contrast in both schemes',async()=>{
        const parse=value=>{const n=value.match(/[0-9.]+/g).map(Number);return [n[0],n[1],n[2],n[3]??1];};
        const over=([r,g,b,a],[R,G,B])=>[r*a+R*(1-a),g*a+G*(1-a),b*a+B*(1-a),1];
        const lum=c=>{const [r,g,b]=c.slice(0,3).map(v=>{v/=255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});return 0.2126*r+0.7152*g+0.0722*b;};
        const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((m,n)=>n-m);return (x+0.05)/(y+0.05);};
        const measured={},shortfalls=[];
        for(const colorScheme of ['dark','light']) {
          const themed=await context.newPage();
          try {
            // Reduced motion, so a colour is read at rest and not part-way through a transition.
            await themed.emulateMedia({colorScheme,reducedMotion:'reduce'});
            await themed.setViewportSize({width:400,height:700});
            // A first view that cannot load leaves the shell's notice up.
            await themed.route(FIRST_VIEW,route=>route.abort());
            await themed.goto(origin+'/ui/index.html');
            await themed.locator('[data-shell-notice]:not([hidden])').waitFor();
            const notice=await themed.locator('[data-shell-notice]').evaluate(e=>({color:getComputedStyle(e).color,wash:getComputedStyle(e).backgroundColor,surface:getComputedStyle(document.body).backgroundColor}));
            await themed.getByRole('button',{name:'Commands',exact:true}).click();
            const query=themed.locator('[data-command-query]');
            await query.waitFor();
            // At rest: the keyboard elsewhere, so the edge is the field's own and not the focus ring.
            await query.evaluate(e=>e.blur());
            const field=await query.evaluate(e=>({edge:getComputedStyle(e).borderTopColor,fill:getComputedStyle(e).backgroundColor,placeholder:getComputedStyle(e,'::placeholder').color,panel:getComputedStyle(e.closest('.palette')).backgroundColor,text:e.placeholder}));
            assert(field.text,'The command field shows a placeholder');
            const surface=parse(notice.surface),wash=over(parse(notice.wash),surface),panel=over(parse(field.panel),surface),fill=over(parse(field.fill),panel);
            const result=measured[colorScheme]={notice:ratio(over(parse(notice.color),wash),wash),fieldEdge:ratio(over(parse(field.edge),panel),panel),placeholder:ratio(over(parse(field.placeholder),fill),fill)};
            await themed.screenshot({path:path.join(output,`${name}-${colorScheme}-contrast.png`)});
            if(!(result.notice>=4.5))shortfalls.push(`${colorScheme} notice ${result.notice.toFixed(2)}`);
            if(!(result.fieldEdge>=3))shortfalls.push(`${colorScheme} field edge ${result.fieldEdge.toFixed(2)} (${field.edge} on ${field.panel})`);
            if(!(result.placeholder>=4.5))shortfalls.push(`${colorScheme} placeholder ${result.placeholder.toFixed(2)}`);
          }finally{await themed.close();}
        }
        report.results.push({engine:name,label:'measured contrast',contrast:Object.fromEntries(Object.entries(measured).map(([scheme,values])=>[scheme,Object.fromEntries(Object.entries(values).map(([part,n])=>[part,Number(n.toFixed(2))]))]))});
        assert.deepEqual(shortfalls,[],'Every measured pair reaches its contrast in both schemes');
      });
      await step('the panel slides in away from the strip on either edge (#189)',async()=>{
        const start={};
        for(const edge of ['right','left']) {
          const railed=await context.newPage();
          try {
            await railed.addInitScript(railHost);
            await railed.setViewportSize({width:56,height:376});
            await railed.goto(origin+'/ui/index.html');
            await railed.locator('[data-ready="true"]').waitFor();
            await railed.emulateMedia({reducedMotion:'no-preference'});
            await railed.addStyleTag({content:'.panel { animation-play-state: paused !important; }'});
            await railed.evaluate(edge=>{
              window.__rail__.host.edge=edge;
              window.__rail__.peek();
            },edge);
            await railed.locator(`.shell[data-edge="${edge}"][data-rail="expanded"]`).waitFor();
            await railed.setViewportSize({width:400,height:900});
            start[edge]=await railed.locator('[data-panel]').evaluate(panel=>{
              const animation=panel.getAnimations().find(entry=>entry.animationName==='panel-in');
              if(!animation)throw new Error('The open panel has no panel-in animation');
              animation.currentTime=0;
              return new DOMMatrixReadOnly(getComputedStyle(panel).transform).m41;
            });
          }finally{await railed.close();}
        }
        // On the right edge the panel is left of the strip and starts nearer it, to the right; on
        // the left edge it is right of the strip and starts nearer it, to the left.
        assert(start.right>0,`on the right edge the panel should start to the right, nearer the strip; it starts at ${start.right}px`);
        assert(start.left<0,`on the left edge the panel should start to the left, nearer the strip; it starts at ${start.left}px`);
        assert.equal(Math.abs(start.left),Math.abs(start.right),'the same distance on both edges');
      });
      await step('bar buttons fill on hover and press as rail buttons do, Wide shows pressed without a ring, and an ended shell tab reads at 4.5:1 (#180, #168)',async()=>{
        const parse=value=>{const n=value.match(/[0-9.]+/g).map(Number);return [n[0],n[1],n[2],n[3]??1];};
        const over=([r,g,b,a],[R,G,B])=>[r*a+R*(1-a),g*a+G*(1-a),b*a+B*(1-a),1];
        const lum=c=>{const [r,g,b]=c.slice(0,3).map(v=>{v/=255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});return 0.2126*r+0.7152*g+0.0722*b;};
        const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((m,n)=>n-m);return (x+0.05)/(y+0.05);};
        const problems=[],measured={};
        for(const colorScheme of ['dark','light']) {
          const themed=await context.newPage();
          try {
            await themed.addInitScript(railHost);
            // Each pane's channel is kept, so the step can end a shell as the host would.
            await themed.addInitScript(()=>{window.__channels__=[];window.__TAURI__.core.Channel=class{constructor(){window.__channels__.push(this);}};});
            await themed.emulateMedia({colorScheme,reducedMotion:'reduce'});
            await themed.setViewportSize({width:860,height:900});
            await themed.goto(origin+'/ui/index.html');
            await themed.locator('[data-ready="true"]').waitFor();
            await themed.evaluate(()=>window.__rail__.peek());
            await themed.locator('[data-panel]').waitFor({state:'visible'});
            await themed.locator('[data-view="shells"]').click();
            await themed.waitForFunction(()=>window.__rail__.host.held===true);
            const wide=themed.locator('[data-wide-toggle]'),collapse=themed.locator('[data-collapse]'),today=themed.locator('[data-view="today"]');
            await wide.waitFor({state:'visible'});
            // A colour as the page computes it from a token, for comparison.
            const token=name=>themed.evaluate(name=>{const probe=document.createElement('div');probe.style.background=`var(${name})`;document.body.append(probe);const value=getComputedStyle(probe).backgroundColor;probe.remove();return value;},name);
            const fill=locator=>locator.evaluate(node=>getComputedStyle(node).backgroundColor);
            const away=()=>themed.mouse.move(5,890);
            const hovered=async locator=>{await locator.hover();const value=await fill(locator);await away();return value;};
            // Held down and moved off before release, so nothing is chosen.
            const held=async locator=>{const box=await locator.boundingBox();await themed.mouse.move(box.x+box.width/2,box.y+box.height/2);await themed.mouse.down();const value=await fill(locator);await away();await themed.mouse.up();return value;};
            const [fillHover,fillActive,wash]=[await token('--fill-hover'),await token('--fill-active'),await token('--accent-wash')];
            const seen=measured[colorScheme]={rail:{hover:await hovered(today),active:await held(today)},collapse:{hover:await hovered(collapse),active:await held(collapse)}};
            if(seen.rail.hover!==fillHover||seen.rail.active!==fillActive)problems.push(`${colorScheme}: the rail buttons are not the reference (${JSON.stringify(seen.rail)})`);
            if(seen.collapse.hover!==fillHover)problems.push(`${colorScheme}: Close panel on hover is ${seen.collapse.hover}, not ${fillHover}`);
            if(seen.collapse.active!==fillActive)problems.push(`${colorScheme}: Close panel held down is ${seen.collapse.active}, not ${fillActive}`);
            // Shells asks for the wide panel, so Wide panel starts pressed: the accent wash and the
            // accent icon, with no edge that reads as a focus ring.
            const pressedNow=()=>themed.waitForFunction(value=>document.querySelector('[data-wide-toggle]').getAttribute('aria-pressed')===value,String(true));
            await pressedNow();
            await away();await wide.evaluate(node=>node.blur());
            const pressed=seen.pressed=await wide.evaluate(node=>({fill:getComputedStyle(node).backgroundColor,edge:getComputedStyle(node).borderTopColor,icon:getComputedStyle(node).color}));
            const strong=await themed.evaluate(()=>{const probe=document.createElement('div');probe.style.color='var(--accent-strong)';document.body.append(probe);const value=getComputedStyle(probe).color;probe.remove();return value;});
            if(pressed.fill!==wash)problems.push(`${colorScheme}: pressed Wide panel fill is ${pressed.fill}, not the accent wash ${wash}`);
            if(parse(pressed.edge)[3]!==0)problems.push(`${colorScheme}: pressed Wide panel has a visible edge ${pressed.edge}, which reads as a focus ring`);
            if(pressed.icon!==strong)problems.push(`${colorScheme}: pressed Wide panel icon is ${pressed.icon}, not ${strong}`);
            await themed.screenshot({path:path.join(output,`${name}-${colorScheme}-bar-pressed.png`),animations:'disabled'});
            // Not pressed, it fills on hover as the others do.
            await wide.click();
            await themed.waitForFunction(()=>document.querySelector('[data-wide-toggle]').getAttribute('aria-pressed')==='false');
            seen.wideHover=await hovered(wide);
            if(seen.wideHover!==fillHover)problems.push(`${colorScheme}: Wide panel on hover is ${seen.wideHover}, not ${fillHover}`);
            await wide.click();
            await pressedNow();
            // Two shells, the first ended: its tab is drawn ended both when it is chosen and not.
            const launch=themed.locator('[data-launch] button[type="submit"]');
            await launch.click();
            await themed.waitForFunction(()=>window.__channels__.length===1);
            await launch.click();
            await themed.waitForFunction(()=>window.__channels__.length===2);
            await themed.evaluate(()=>window.__channels__[0].onmessage({event:'terminal.exit'}));
            const ended=themed.locator('.terminals .tab[data-ended="true"] [role="tab"]');
            await ended.waitFor();
            // The text against what is really behind it: each background up the tree laid over the next.
            const contrastOf=()=>ended.evaluate(node=>{const layers=[];for(let at=node;at;at=at.parentElement)layers.push(getComputedStyle(at).backgroundColor);layers.push(getComputedStyle(document.documentElement).backgroundColor);return {color:getComputedStyle(node).color,layers};});
            const read=async()=>{const {color,layers}=await contrastOf();let ground=[255,255,255,1];for(const layer of layers.reverse())ground=over(parse(layer),ground);return ratio(over(parse(color),ground),ground);};
            seen.endedBehind=await read();
            await ended.click();
            await themed.waitForFunction(()=>document.querySelector('.terminals .tab[data-ended="true"] [role="tab"]').getAttribute('aria-selected')==='true');
            await away();
            seen.endedChosen=await read();
            await themed.screenshot({path:path.join(output,`${name}-${colorScheme}-ended-tab.png`),animations:'disabled'});
            for(const which of ['endedBehind','endedChosen'])if(!(seen[which]>=4.5))problems.push(`${colorScheme}: the ended tab (${which==='endedChosen'?'chosen':'not chosen'}) reads at ${seen[which].toFixed(2)}:1`);
          }finally{await themed.close();}
        }
        report.results.push({engine:name,label:'measured bar and tab states',measured});
        assert.deepEqual(problems,[],JSON.stringify(measured));
      });
      await step('the rail: every strip and bar button in Tab, names that say what they do, the keyboard kept when the panel closes',async()=>{
        // With no rail the mark is the brand, not a disabled control (#187).
        const brand=page.locator('[data-rail-toggle]');
        assert.equal(await brand.getAttribute('aria-hidden'),'true');
        assert.equal(await brand.getAttribute('aria-expanded'),null);
        assert.equal(await brand.getAttribute('aria-controls'),null);
        assert.equal(await page.getByRole('button',{name:'Open Sesame',exact:true}).count(),0);
        const railed=await context.newPage();
        try {
          await railed.addInitScript(railHost);
          await railed.setViewportSize({width:56,height:376});
          await railed.goto(origin+'/ui/index.html');
          await railed.locator('[data-ready="true"]').waitFor();
          const mark=railed.locator('[data-rail-toggle]');
          const where=()=>railed.evaluate(()=>{const e=document.activeElement;if(!e||e===document.body)return 'BODY';return e.matches('[data-rail-toggle]')?'mark':e.matches('[data-collapse]')?'collapse':e.dataset.view||e.querySelector('.label-hidden')?.textContent||e.tagName;});
          const tabs=async count=>{await railed.evaluate(()=>document.activeElement?.blur());const seen=[];for(let i=0;i<count;i++){await railed.keyboard.press('Tab');seen.push(await where());}return seen;};
          // Every button on the strip is reached with Tab, in WebKit too (#183).
          const strip=await tabs(9);
          for(const id of ['mark','today','projects','focus','shells','agents','Commands','Settings'])assert(strip.includes(id),`Tab reaches ${id} on the strip; reached ${strip.join(' ')}`);
          // A peek: the mark keeps the open panel open; it does not offer to open it (#186).
          await railed.setViewportSize({width:400,height:900});
          await railed.evaluate(()=>window.__rail__.peek());
          await railed.locator('[data-panel]').waitFor({state:'visible'});
          assert.equal(await mark.getAttribute('aria-expanded'),'true');
          assert.equal(await railed.getByRole('button',{name:'Keep the panel open',exact:true}).count(),1);
          // Open to stay: the mark and the bar's control have a name each (#186).
          await railed.locator('[data-view="today"]').click();
          await railed.waitForFunction(()=>window.__rail__.host.held===true);
          assert.equal(await railed.getByRole('button',{name:'Close the panel',exact:true}).count(),1);
          assert.equal(await railed.getByRole('button',{name:'Close panel',exact:true}).count(),1);
          // The bar's control is reached with Tab, and closing the panel with it leaves the
          // keyboard on the mark, not on the page (#183, #182).
          const held=await tabs(14);
          assert(held.includes('collapse'),`Tab reaches the bar's close control; reached ${held.join(' ')}`);
          await railed.locator('[data-collapse]').focus();
          await railed.keyboard.press('Enter');
          await railed.waitForFunction(()=>window.__rail__.host.expanded===false);
          assert.equal(await where(),'mark','closing from the bar puts the keyboard on the mark');
          // Escape from a control in a view.
          await railed.locator('[data-view="projects"]').click();
          await railed.locator('[data-widget-view="projects"]').waitFor({state:'visible'});
          await railed.locator('[data-widget-view="projects"]').locator('button,input,textarea,select').first().focus();
          await railed.keyboard.press('Escape');
          await railed.waitForFunction(()=>window.__rail__.host.expanded===false);
          assert.equal(await where(),'mark','Escape from a view puts the keyboard on the mark');
          // The host closes the panel while the keyboard is on a setting.
          await railed.getByRole('button',{name:'Settings',exact:true}).click();
          await railed.locator('[data-rail-edge]').focus();
          await railed.evaluate(()=>window.__rail__.close());
          await railed.waitForFunction(()=>document.querySelector('.shell').dataset.rail==='collapsed');
          assert.equal(await where(),'mark','a close from the host puts the keyboard on the mark');
          // A keyboard user's close: the mark has the keyboard and its ring, until the window
          // loses the keyboard to another application, which every close in the app does. The
          // closed strip then shows no ring, and the ring is back when the window has the keyboard.
          await railed.locator('[data-view="today"]').click();
          await railed.waitForFunction(()=>window.__rail__.host.held===true);
          await railed.locator('[data-view="today"]').focus();
          for(let i=0;i<20&&!(await railed.evaluate(()=>document.querySelector('[data-panel]').contains(document.activeElement)));i++)await railed.keyboard.press('Tab');
          assert(await railed.evaluate(()=>document.querySelector('[data-panel]').contains(document.activeElement)),'Tab reaches the panel');
          await railed.evaluate(()=>window.__rail__.close());
          await railed.waitForFunction(()=>document.querySelector('.shell').dataset.rail==='collapsed');
          const ring=()=>mark.evaluate(e=>({focused:document.activeElement===e,visible:e.matches(':focus-visible'),outline:getComputedStyle(e).outlineStyle}));
          assert.deepEqual(await ring(),{focused:true,visible:true,outline:'solid'},'a keyboard close leaves the keyboard and its ring on the mark while the window has the keyboard');
          await railed.evaluate(()=>window.dispatchEvent(new Event('blur')));
          assert.deepEqual(await ring(),{focused:true,visible:true,outline:'none'},'the closed strip shows no ring once the window has lost the keyboard');
          await railed.evaluate(()=>window.dispatchEvent(new Event('focus')));
          assert.deepEqual(await ring(),{focused:true,visible:true,outline:'solid'},'the ring is back when the window has the keyboard again');
        }finally{await railed.close();}
      });
      await step('initial widget failure does not strand shell restoration',async()=>{
        const recovering=await context.newPage();
        try {
          await recovering.route(FIRST_VIEW,route=>route.abort());
          await recovering.goto(origin+'/ui/index.html');
          await recovering.locator('[data-shell-notice]:not([hidden])').waitFor();
          await recovering.locator('[data-view="shells"]').click();
          await recovering.locator('[data-launch]').waitFor();
          await recovering.waitForTimeout(100);
          assert.equal(await recovering.locator('.shell').getAttribute('aria-busy'),'false');
          assert.equal(await recovering.locator('.shell').getAttribute('data-ready'),'true');
          assert.equal(await recovering.evaluate(()=>window.__fixture__.settings['shell.lastView']),'shells');
        }finally{await recovering.close();}
      });
      assert.deepEqual(errors,[]);
    }catch(error){
      const state=await Promise.race([page.evaluate(()=>({url:location.href,ready:document.readyState,shellReady:document.querySelector('.shell')?.dataset.ready,busy:document.querySelector('.shell')?.getAttribute('aria-busy'),notice:document.querySelector('[data-shell-notice]')?.textContent,resources:performance.getEntriesByType('resource').map(r=>r.name)})).catch(e=>({error:String(e)})),new Promise(resolve=>setTimeout(()=>resolve({error:'diagnostic observation timed out'}),2000))]);
      await writeFile(path.join(output,`${name}-diagnostic.json`),JSON.stringify({state,events,requests,errors},null,2));
      await page.screenshot({path:path.join(output,`${name}-failure.png`),fullPage:true}).catch(()=>{});report.results.push({engine:name,passed:false,error:error.stack});throw error;}
    finally {await browser.close();}
  }
}finally {
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
}
console.log(JSON.stringify(report,null,2));
