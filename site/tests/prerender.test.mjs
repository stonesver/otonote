import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pinSnapshot} from '../src/runtime/pin-snapshot.mjs';
import {snapshot} from '../src/runtime/content.mjs';
import {prepareHtml, redirectHtml} from '../../tools/prerender_html.mjs';
import vm from 'node:vm';

test('pinned snapshot is lazy, immutable and shared with legacy interaction modules', async () => {
  globalThis.location = new URL('https://example.test/global/en/');
  delete globalThis[Symbol.for('ournotes.content.snapshot.v1')];
  const root = '/content/releases/' + 'a'.repeat(24) + '/';
  const text = JSON.stringify({schemaVersion:1,root,region:'global',locales:{en:{files:{}}}});
  const pointer = {schemaVersion:1,manifest:root+'manifest.json',sha256:createHash('sha256').update(text).digest('hex')};
  const calls = [];
  globalThis.fetch = async url => {calls.push(url); return new Response(text);};
  pinSnapshot(pointer);
  assert.deepEqual(calls, []);
  const [one,two] = await Promise.all([snapshot(),snapshot()]);
  assert.equal(one,two);
  assert.deepEqual(calls,[pointer.manifest]);
  delete globalThis[Symbol.for('ournotes.content.snapshot.v1')];
  pinSnapshot(pointer);
  globalThis.fetch = async () => new Response(null,{status:503});
  await assert.rejects(snapshot(), /503/);
  globalThis.fetch = async url => {calls.push(url); return new Response(text);};
  assert.deepEqual(await snapshot(),one);
  assert.deepEqual(calls,[pointer.manifest,pointer.manifest]);
  delete globalThis[Symbol.for('ournotes.content.snapshot.v1')];
  pinSnapshot({...pointer,sha256:'0'.repeat(64)});
  await assert.rejects(snapshot(), /校验失败/);
  delete globalThis[Symbol.for('ournotes.content.snapshot.v1')];
});

const args = {app:{routes:[],endpoints:{},scripts:{'/src/layouts/BaseLayout.astro?astro':'scripts/base.js','/src/components/Live2DWorkbench.astro?astro':'scripts/tool.js'}},codeRoot:'/app/releases/abc/',contentRoot:'/content/releases/abc/',base:'/global/en/',pointer:{},bootstrap:'void 0;',css:'page.css',locale:'en',route:'tools/live2d',derivedRoot:'/rendered/releases/pair/'};
test('team panels share checked cards and rules, and only include the replaceable markup',()=>{
  const cards={memberCards:[{id:'c',skills:[{name:'skill'}]}],supportCards:[]};
  const build=(tag,field,route)=>{
    const data={...cards,[field]:{tables:{Event:[]}},locale:'en'};
    return prepareHtml(`<header>Shell<nav data-page-editions></nav><div class="context-switcher__panel"></div></header>
      <main><team-center-nav></team-center-nav><${tag}><script type="application/json">${JSON.stringify(data)}</script></${tag}></main>
      <script type="module" src="${args.codeRoot}scripts/base.js"></script>
      <script type="module" src="${args.codeRoot}scripts/${tag}.js"></script>`,{...args,route});
  };
  const event=build('event-efficiency-tool','rules','tools/event-efficiency');
  const free=build('team-draft-workbench','formalRules','tools/deck-builder');
  const fixed=build('team-center','rules','tools/team');
  const entries=[event,free,fixed].map((result,i)=>[args.base+i+'/',result.panel]);
  for(const result of [event,free,fixed]){
    const {panel,payloads}=result;
    assert.equal(panel.cards,event.panel.cards);
    assert.equal(panel.rules,event.panel.rules);
    const bytes=payloads.find(p=>p.name===panel.hash+'.json').bytes;
    assert.equal(createHash('sha256').update(bytes).digest('hex'),panel.hash);
    const body=JSON.parse(bytes);
    assert.deepEqual(body.data,{locale:'en'});
    assert.match(body.html,/data-page-editions/);
    assert.match(body.html,/context-switcher__panel/);
    assert.doesNotMatch(body.html,/Shell|data-tool-pending|data-tool-gate|<header|<head>|<body>/);
    assert.deepEqual(JSON.parse(payloads.find(p=>p.name===panel.cards+'.json').bytes),cards);
  }
  const html=event.withPanels(entries);
  assert.equal((html.match(/rel="preload" as="fetch"/g)??[]).length,2);
  assert.ok(!html.includes('payloads/'+free.panel.hash+'.json'));
  const config=JSON.parse(html.match(/globalThis\[Symbol\.for\('ournotes\.prerender\.v1'\)\]=(.*?);<\/script>/)[1]);
  assert.deepEqual(config.team.panels[args.base+'1/'].modules,['scripts/team-draft-workbench.js']);
  assert.equal(config.team.panels[args.base+'1/'].field,'formalRules');
});

test('only direct trial links warm the trial modules, without repeating shared imports',()=>{
  const app={...args.app,scripts:{...args.app.scripts,'site/src/lib/trial-tasks-ui.mjs':'trial.js'},
    modulePreloads:{'trial.js':['trial.js','shared.js','plan.js'],'scripts/tool.js':['scripts/tool.js','shared.js']}};
  const result=prepareHtml(`<main><team-center-nav></team-center-nav><event-efficiency-tool></event-efficiency-tool></main>
    <script type="module" src="${args.codeRoot}scripts/tool.js"></script>`,{...args,app,route:'tools/event-efficiency'});
  const html=result.withPanels([]);
  assert.match(html,/prerender\/bootstrap.js" fetchpriority="high"/);
  const script=html.match(/<script>(if\(new URLSearchParams.*?)<\/script>/s)[1];
  const links=[];
  const document={createElement:()=>({}),head:{append:link=>links.push(link)}};
  const run=search=>vm.runInNewContext(script,{URLSearchParams,location:{search},document});
  run('?eventId=8');
  assert.deepEqual(links,[]);
  run('?eventId=8&eventTask=trial');
  assert.deepEqual(links,['trial.js','plan.js'].map(path=>({rel:'modulepreload',href:args.codeRoot+path})));
});

test('old optimizer bookmarks keep server, team, song and anchor in the canonical workbench', () => {
  const here = new URL('https://example.test/jp/en/tools/optimizer/?server=jp&members=member-1&song=track-1#song-settings');
  const html = redirectHtml('/jp/en/tools/deck-builder/', 'en', {preserveLocation:true});
  let destination;
  vm.runInNewContext(html.match(/<script>(.*?)<\/script>/s)[1], {URL, location:{href:here.href,search:here.search,hash:here.hash,replace:value=>destination=value}});
  assert.equal(destination,'https://example.test/jp/en/tools/deck-builder/'+here.search+here.hash);
});
test('tool HTML prepares automatically with the original loading scene and preloads interaction modules', () => {
  const input = '<html><head></head><body><main><live2d-workbench><script type="application/json" data-l2d-config>{"models":[1]}</script><button>Open</button></live2d-workbench></main><script type="module" src="https://prerender.invalid/app/releases/abc/scripts/tool.js"></script><script type="module" src="/app/releases/abc/scripts/base.js"></script></body></html>';
  const result = prepareHtml(input,args);
  assert.equal(result.payloads.length,1);
  assert.deepEqual(JSON.parse(result.payloads[0].bytes),{models:[1]});
  assert.match(result.html,/<live2d-workbench inert=""/);
  assert.match(result.html,/<live2d-workbench[^>]* hidden=""/);
  assert.match(result.html,/\[data-tool-pending\]\s*\{\s*display:\s*none\s*!important/);
  assert.doesNotMatch(result.html,/data-tool-start/);
  assert.match(result.html,/data-tool-status/);
  assert.match(result.html,/loading-companion/);
  assert.match(result.html,/loading-beat/);
  assert.match(result.html,/rel="modulepreload" href="\/app\/releases\/abc\/scripts\/tool.js"/);
  assert.match(result.html,/data-deferred-module="\/app\/releases\/abc\/scripts\/tool.js"/);
  assert.doesNotMatch(result.html,/src="[^"]*tool.js"/);
  assert.match(result.html,/type="module" src="[^"]*base.js"/);
  assert.doesNotMatch(result.html,/prerender.invalid/);
});
test('ordinary pages retain data and scripts, expose first images without waiting for JS', () => {
  const result = prepareHtml('<html><head></head><body><main><h1>Cards</h1><img data-src="/media/a.webp" data-controlled-lazy="pending"><script type="application/json">{"x":1}</script></main></body></html>',{...args,route:'cards/members'});
  assert.equal(result.payloads.length,0);
  assert.match(result.html,/src="\/content\/releases\/abc\/public\/media\/a.webp"/);
  assert.match(result.html,/<h1>Cards<\/h1>/);
  assert.doesNotMatch(result.html,/data-tool-start/);
});

test('tool payload and complete static code closure start from the HTML head',()=>{
 const app={...args.app,modulePreloads:{'scripts/tool.js':['scripts/tool.js','chunks/shared.js','chunks/leaf.js'],'scripts/base.js':['scripts/base.js','chunks/shared.js']},workspacePreloads:['chunks/workspace.js','chunks/leaf.js']};
 const result=prepareHtml('<html><head></head><body><main><team-draft-workbench><script type="application/json">{"cards":[]}</script></team-draft-workbench></main><script type="module" src="/app/releases/abc/scripts/tool.js"></script><script type="module" src="/app/releases/abc/scripts/base.js"></script></body></html>',{...args,app,route:'tools/deck-builder'});
 const head=result.html.split('</head>')[0];
 const payload=args.derivedRoot+'payloads/'+result.payloads[0].name;
 assert.ok(head.includes(`rel="preload" as="fetch" crossorigin="anonymous" href="${payload}"`),'data download must not wait for DOMContentLoaded');
 for(const file of ['scripts/tool.js','scripts/base.js','chunks/shared.js','chunks/leaf.js'])assert.equal(head.split(`rel="modulepreload" href="${args.codeRoot+file}"`).length-1,1,`${file} should be preloaded once`);
 assert.ok(head.includes('workspacePreloads'),'intent can preload the workspace closure');
 assert.ok(!head.includes('rel="modulepreload" href="/app/releases/abc/chunks/workspace.js"'),'popup remains lazy until intent');
});
for (const [route, tag] of [['song-ranking','song-ranking'],['event-efficiency','event-efficiency-tool'],['team','team-center'],['arena','arena-team-workbench'],['deck-builder','team-draft-workbench'],['song-calculator','scoring-research-workbench']]) {
  test(`${route} keeps its controls hidden while preparing the cached payload`, () => {
    const result = prepareHtml(`<html><head></head><body><main><${tag}><h2>Results</h2><script type="application/json">{"rows":[1,2]}</script></${tag}></main><script type="module" src="/app/releases/abc/scripts/tool.js"></script></body></html>`, {...args,route:`tools/${route}`});
    assert.equal(result.payloads.length,1);
    assert.match(result.html,/<h2>Results<\/h2>/);
    assert.match(result.html,/data-deferred-json/);
    assert.match(result.html,new RegExp(`<${tag}[^>]* hidden=""`));
    assert.match(result.html,/rel="modulepreload"/);
    assert.doesNotMatch(result.html,/data-tool-start/);
  });
}
test('unavailable calculator preserves explanation without loading calculation modules', () => {
  const result = prepareHtml('<html><head></head><body><main data-scoring-unavailable>Unavailable</main><script type="module" src="/app/releases/abc/scripts/tool.js"></script></body></html>',{...args,route:'tools/optimizer'});
  assert.match(result.html,/data-scoring-unavailable/);
  assert.match(result.html,/data-deferred-module/);
  assert.doesNotMatch(result.html,/data-tool-start/);
});
test('site notifications start with the shell while tools prepare or remain unavailable', () => {
  const notification = '/app/releases/abc/scripts/notifications.js';
  const app = {...args.app, scripts:{...args.app.scripts,
    '/src/components/SiteNotifications.astro?astro&type=script&index=0&lang.ts':'scripts/notifications.js'}};
  for (const [route, tag] of [['tools/deck-builder','team-draft-workbench'], ['tools/song-calculator','scoring-research-workbench'], ['my-growth','personal-growth-workbench']]) for (const main of [`<${tag}></${tag}>`, '<p data-scoring-unavailable>Unavailable</p>']) {
    const result = prepareHtml(`<html><head></head><body><main>${main}</main><script type="module" src="${notification}"></script><script type="module" src="/app/releases/abc/scripts/tool.js"></script></body></html>`, {...args, app, route});
    assert.match(result.html, new RegExp(`<script type="module" src="${notification}"`));
    assert.ok(!result.html.includes(`data-deferred-module="${notification}"`));
    assert.match(result.html, /data-deferred-module="\/app\/releases\/abc\/scripts\/tool.js"/);
  }
});
test('prerendered pages load shared styles before inline or linked route styles', () => {
  const app = {...args.app, sharedCss:'chunks/shell.css', workspaceCss:'chunks/workspaces.css'};
  for (const route of ['', 'tools/deck-builder']) {
    const {html} = prepareHtml('<main>Ready</main>', {...args, app, route, stylesheet:'.page{}'});
    const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"|<style data-prerender-styles/g)]
      .map(match => match[1] ?? 'inline');
    assert.deepEqual(styles, [args.codeRoot + app.sharedCss, args.codeRoot + app.workspaceCss,
      route ? args.codeRoot + args.css : 'inline']);
  }
});

test('styles arrive in HTML without a second request and keep code asset URLs', () => {
  const result = prepareHtml('<html><head></head><body><main>Ready</main></body></html>',{...args,route:'characters',css:'pages/characters.css',stylesheet:'.a{background:url(../assets/a.webp)}.b{background:url("data:image/svg+xml,%3Csvg%3E")}'});
  assert.match(result.html,/<style data-prerender-styles="">/);
  assert.match(result.html,/url\("\/app\/releases\/abc\/assets\/a.webp"\)/);
  assert.match(result.html,/data:image\/svg\+xml,%3Csvg%3E/);
  assert.doesNotMatch(result.html,/<link rel="stylesheet"/);
});

for(const route of ['tools/deck-builder','tools/song-calculator','tools/event-efficiency']) {
  test(`${route} reuses versioned CSS instead of retransmitting it in every HTML response`,()=>{
    const stylesheet='.tool{color:purple}'.repeat(30000);
    const result=prepareHtml('<html><head></head><body><main>Tool</main></body></html>',
      {...args,route,css:'pages/tool-ABC.css',stylesheet});
    assert.doesNotMatch(result.html,/data-prerender-styles/);
    assert.match(result.html,/<link rel="stylesheet" href="\/app\/releases\/abc\/pages\/tool-ABC.css">/);
    assert.ok(result.html.length<50000,'large tool styles must remain in the immutable code asset');
    assert.ok(result.html.indexOf('rel="stylesheet"')<result.html.indexOf('<script>'),'discover the render-blocking stylesheet immediately');
  });
}

test('personal growth retains the original automatic loading scene outside the tools route', () => {
  const result=prepareHtml('<html><head></head><body><main><personal-growth-workbench><script type="application/json">{"cards":[]}</script><h2>My growth</h2></personal-growth-workbench></main><script type="module" src="/app/releases/abc/scripts/tool.js"></script></body></html>',{...args,route:'my-growth'});
  assert.equal(result.payloads.length,1);assert.match(result.html,/loading-companion/);assert.match(result.html,/data-deferred-module/);assert.match(result.html,/personal-growth-workbench inert/);
});

test('old story category bookmarks redirect to modules while retaining server and filters', async () => {
 const {redirectHtml} = await import('../../tools/prerender_html.mjs');
 const vm = await import('node:vm');
 for(const [category,section] of [['main','main'],['extra','extra'],['viewpoint','viewpoint'],['friendship','friendship'],['event','events']]) {
  const html=redirectHtml('/global/zh-CN/stories/main/','zh-CN',{storyDirectory:true});
  const location=new URL(`https://example.test/global/zh-CN/stories/?category=${category}&server=global-kr&q=hello#results`);
  let target; location.replace=value=>{target=new URL(value);};
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{location,URL,URLSearchParams});
  assert.equal(target.pathname,`/global/zh-CN/stories/${section}/`);
  assert.equal(target.search,'?server=global-kr&q=hello');
  assert.equal(target.hash,'#results');
 }
});


test('tool pages share an integrity-bound rules payload without duplicating rules in page data', () => {
  const rules = { tables: { MemberCard: [{ _id: 1 }] }, sourceReleaseId: 'fixture' };
  const render = (field, labels) => prepareHtml(`<html><head></head><body><main><team-draft-workbench><script type="application/json">${JSON.stringify({ labels, [field]: rules })}</script></team-draft-workbench></main></body></html>`, { ...args, route: 'tools/deck-builder' });
  const a = render('formalRules', { title: 'Team' }), b = render('rules', { title: 'Rewards' });
  assert.equal(a.payloads.length, 2); assert.equal(b.payloads.length, 2);
  assert.equal(a.payloads[0].name, b.payloads[0].name);
  assert.deepEqual(JSON.parse(a.payloads[0].bytes), rules);
  assert.deepEqual(JSON.parse(a.payloads[1].bytes), { labels: { title: 'Team' } });
  assert.match(a.html, /data-rules-field="formalRules"/);
  assert.match(b.html, /data-rules-field="rules"/);
  assert.equal((a.html.match(/rel="preload" as="fetch"/g) ?? []).length, 2);
});

test('large ordinary route stylesheets and shared prerender runtime scripts stay cached in code releases', () => {
  const stylesheet = '.music-row{display:grid}'.repeat(1000);
  const result = prepareHtml('<html><head></head><body><main>Music</main></body></html>', {
    ...args,
    route: 'music',
    css: 'pages/music-ABC.css',
    stylesheet
  });
  assert.doesNotMatch(result.html, /data-prerender-styles/);
  assert.match(result.html, /<link rel="stylesheet" href="\/app\/releases\/abc\/pages\/music-ABC.css">/);
  assert.match(result.html, /<script defer="" src="\/app\/releases\/abc\/prerender\/bootstrap.js"><\/script>/);
  assert.match(result.html, /<script defer="" src="\/app\/releases\/abc\/prerender\/navigation.js"><\/script>/);
  const config = JSON.parse(result.html.match(/globalThis\[Symbol\.for\('ournotes\.prerender\.v1'\)\]=(.*?);<\/script>/)[1]);
  assert.equal(config.app.routes, undefined);
  assert.equal(config.app.scripts, undefined);
});

test('fixed-team pages share checked card details without preloading them for empty teams', () => {
 const cards={memberCards:[{id:'member-card-1',skills:['leader']}],supportCards:[{id:'support-card-1',skills:[]}]};
 const urls=[];
 for (const [tag,route,field] of [['team-center','team','rules'],['scoring-research-workbench','song-calculator','formalRules']]) {
  const data={...cards,[field]:{tables:{}},tracks:[{id:'music-1'}]};
  const result=prepareHtml(`<main><${tag}><script type="application/json">${JSON.stringify(data)}</script></${tag}></main>`,{...args,route:'tools/'+route});
  const hash=result.html.match(/data-cards-sha256="([^"]+)"/)[1];
  const url=args.derivedRoot+'payloads/'+hash+'.json';
  urls.push(url);
  assert.ok(result.html.includes(`data-deferred-cards="${url}"`));
  assert.ok(!result.html.includes(`href="${url}"`));
  assert.deepEqual(JSON.parse(result.payloads.find(p=>p.name===hash+'.json').bytes),cards);
  const page=result.payloads.map(p=>JSON.parse(p.bytes)).find(p=>p.tracks);
  assert.deepEqual(page.memberCards,[{id:'member-card-1'}]);
  assert.deepEqual(page.supportCards,[{id:'support-card-1'}]);
 }
 assert.equal(urls[0],urls[1]);
});
