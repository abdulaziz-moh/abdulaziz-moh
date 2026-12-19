// Daily public GitHub activity cards. Uses Node's built-ins and the workflow's GitHub token.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const iso = d => new Date(d).toISOString().slice(0, 10);
const offset = (date, days) => iso(Date.parse(date) + days * 86400000);
const yearOf = date => Number(date.slice(0, 4));
const dateLabel = (date, year = false) => new Date(date).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', ...(year && {year:'numeric'}), timeZone: 'UTC'
});
const count = n => n.toLocaleString('en-US');

async function query(fields, variables, extra = '') {
  const request = 'query($login: String! ' + extra + ') { user(login:$login) { ' + fields + ' } }';
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST', signal: AbortSignal.timeout(45000),
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({query: request, variables})
  });
  if (!response.ok) throw Error('GitHub returned ' + response.status);
  const {data, errors} = await response.json();
  if (errors?.length) throw Error(errors.map(e => e.message).join('; '));
  assert(data?.user, 'Missing GitHub user');
  return data.user;
}

async function fetchActivity(login, today) {
  const from = offset(today, -364) + 'T00:00:00Z';
  const user = await query(`
    createdAt
    pullRequests(first: 1) { totalCount }
    contributionsCollection(from: $from) { totalCommitContributions }
  `, {login, from}, ', $from: DateTime!');
  const repos = [];
  let after = null;
  do {
    const {repositories} = await query(`
      repositories(first:50, after:$after, visibility:PUBLIC, ownerAffiliations:[OWNER]) {
        pageInfo { endCursor hasNextPage }
        nodes {
          isFork stargazerCount
          languages(first:100) { pageInfo { hasNextPage } edges { size node { name } } }
        }
      }`, {login, after}, ', $after: String');
    repos.push(...repositories.nodes);
    after = repositories.pageInfo.hasNextPage ? repositories.pageInfo.endCursor : null;
  } while (after);

  const bytes = {};
  for (const repo of repos) {
    if (repo.isFork) continue;
    assert(!repo.languages.pageInfo.hasNextPage, 'Truncated language data');
    for (const {node, size} of repo.languages.edges)
      bytes[node.name] = (bytes[node.name] ?? 0) + size;
  }
  const days = new Map();
  for (let year = yearOf(user.createdAt); year <= yearOf(today); year++) {
    const start = year + '-01-01T00:00:00Z';
    const end = (year === yearOf(today) ? today : year + '-12-31') + 'T23:59:59Z';
    const {contributionsCollection} = await query(`
      contributionsCollection(from:$start, to:$end) {
        contributionCalendar { weeks { contributionDays { date contributionCount } } }
      }`, {login, start, end}, ', $start: DateTime!, $end: DateTime!');
    for (const {contributionDays} of contributionsCollection.contributionCalendar.weeks)
      for (const {date, contributionCount} of contributionDays)
        if (yearOf(date) === year && date <= today) days.set(date, contributionCount);
  }
  return {today, days, bytes, since: user.createdAt.slice(0,10),
    commits: user.contributionsCollection.totalCommitContributions,
    pulls: user.pullRequests.totalCount, repos: repos.length,
    stars: repos.reduce((v, r) => v + r.stargazerCount, 0)};
}

export function summarize(input) {
  const {today, days, bytes, since} = input;
  const daily = [];
  let run = 0, best = 0, bestEnd, current = 0;
  for (let date = since; date <= today; date = offset(date,1)) {
    const n = days.get(date);
    assert(Number.isInteger(n) && n >= 0, 'Incomplete calendar on ' + date);
    daily.push(n);
    run = n ? run + 1 : 0;
    if (run > best) { best = run; bestEnd = date; }
    // Keep a streak through yesterday alive while today is still in progress.
    if (date < today || n) current = run;
  }
  const recent = daily.slice(-365);
  const languages = Object.entries(bytes).sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = languages.reduce((n, [, size]) => n + size, 0);
  assert(total > 0 && daily.length, 'No activity data');
  const top = languages.slice(0, 6);
  if (languages.length > 6) top.push(['Other', total - top.reduce((n, [, v]) => n + v, 0)]);
  const share = top.map(([name,size]) => ({name, fraction:size/total}));
  return {...input, current, best, bestEnd, share, recent:recent.slice(-28),
    all:daily.reduce((a,b)=>a+b,0), active:recent.filter(Boolean).length,
    contributions:recent.reduce((a,b)=>a+b,0)};
}

const ink='#081336', cream='#fff6e3', mint='#59f4bd', gold='#ffbf65', lilac='#c7b5ff', blue='#87caff', muted='#bacbea';
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const text = (x,y,value,size,color=cream,weight=500,anchor='start') =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" text-anchor="${anchor}">${escape(value)}</text>`;
const circle = (x,y,r,fill,attr='') => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" ${attr}/>`;
const rect = (x,y,w,h,c,r=0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`;
const path = (d,c) => `<path d="${d}" fill="${c}"/>`;
const stroke = (d,c,width=2) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const at = (x,y,content,s=1) => `<g transform="translate(${x} ${y}) scale(${s})">${content}</g>`;
const gradient = (id, colors, vertical=false) => `<linearGradient id="${id}" ${vertical?'x2="0" y2="1"':''}>` +
  colors.map((color,i)=>`<stop offset="${i/(colors.length-1)}" stop-color="${color}"/>`).join('') + '</linearGradient>';
const stars = (w,h,n=55) => {
  let art='';
  for(let i=0;i<n;i++){
    const x=(i*71+i*i*7+19)%w, y=(i*i*17+29*i+9)%h;
    art+= i%12 ? circle(x,y,i%3===0?1:0.65,'#8db5fb', 'opacity=".4"') :
      at(x,y,path('M-4 0 Q0 0 0-5 Q0 0 4 0 Q0 0 0 5 Q0 0-4 0',cream));
  }
  return art;
};
function card(w,h,title,desc,inner) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="title desc">
<title id="title">${escape(title)}</title><desc id="desc">${escape(desc)}</desc>
<defs>
<clipPath id="frame">${rect(0,0,w,h,ink,16)}</clipPath>
${gradient('sky',[ink,'#112354','#233b78'])}
${gradient('sun',['#ffdf85','#ff9d46','#fa566e'],true)}
${gradient('dusk',['#162758','#414886','#cd6085','#ff9960'],true)}
${gradient('haze',[ink,'#102052','#192d63'])}
<linearGradient id="shade"><stop stop-color="#102052"/><stop offset="1" stop-color="#102052" stop-opacity="0"/></linearGradient>
<pattern id="lights" width="6" height="9" patternUnits="userSpaceOnUse">
${rect(1,0,2,2,'#ffc46b')}${rect(4,4,1.5,2,'#86ace6')}
</pattern>
</defs>
<style>text{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif} @media(prefers-reduced-motion:no-preference){.train{animation:arrive 4s ease-out}@keyframes arrive{from{transform:translate(120px,0)}to{transform:translate(0,0)}}.ring{animation:rise 1.2s ease-out}@keyframes rise{from{opacity:.38}to{opacity:1}}}</style>
<g clip-path="url(#frame)">${rect(0,0,w,h,'url(#sky)')}${inner}</g></svg>\n`;
}

// A small evening panorama in the same palette as the Addis Ababa masthead.
function skyline() {
  let art=rect(0,0,340,208,'url(#dusk)') + stars(339,75,40);
  art+=circle(211,106,68,'#ffb367','opacity=".11"')+circle(211,106,58,'url(#sun)');
  art+=path('M0 125L43 111 80 98 123 118 146 109 164 115 195 123 233 117 283 94 325 99 340 91V208H0Z','#615192');
  art+=path('M0 153L72 125 105 118 158 139 185 135 222 142 250 126 278 122 309 111 340 106V208H0Z','#353b7e');
  for (const [x,y] of [[173,85],[188,76],[202,80],[216,68]])
    art+=at(x,y,stroke('M0 0q3 0 5 3q2-3 5-3','#4a3454',1.5));
  for(let i=0,x=0;x<340;i++){
    const width=8+(i*17)%13, y=127+((i*37)%44);
    art+=rect(x,y,width,208-y,'#1c285b')+rect(x+1,y+3,width-3,193-y,'url(#lights)');
    art+=rect(x+width-3,y,3,188-y,'#42538d');
    x+=width+1;
  }
  art+=path('M245 175L248 87 253 53 273 56 279 91 282 175Z','#0a1843');
  art+=path('M252 68L263 80 273 66 276 167H249Z','url(#lights)');
  art+=stroke('M246 155L249 87 253 53 263 72 273 56 279 91 281 169M253 53L273 56M252 68L263 57 274 69M257 55V45M268 55V49','#ffd485',1.2);
  art+=stroke('M263 73V161M253 55L249 161M273 56L276 161','#7693c9',1.4);
  for (const [x,y,w] of [[106,139,27],[134,123,16],[171,152,23],[197,132,16],[222,142,28],[288,121,27],[312,105,26]]) {
    art+=rect(x,y,w,208-y,'#0b1941')+rect(x+3,y+3,w-6,190-y,'url(#lights)')+rect(x,y,2,185-y,'#f99363');
  }
  art+=path('M0 182Q45 163 92 175T175 172T258 171T342 160V208H0Z',ink);
  for (let i=0;i<55;i++) art+=rect((i*47)%338,175+((i*19)%30),2+i%5,1.6,i%3===0?mint:gold,1);
  art+=stroke('M108 224Q214 173 345 174',ink,16)+stroke('M110 218Q214 168 345 169','#ffac63',2);
  art+='<g class="train">'+at(242,157,path('M0 11Q2 0 12 0H104V11Z',cream)+rect(9,2,94,5,ink,2)+rect(2,8,101,2,mint)+
    Array.from({length:12},(_,i)=>rect(11+8*i,3,5,3,gold)).join(''))+'</g>';
  return art+rect(0,0,124,208,'url(#shade)');
}
function overview(s, compact=false) {
  const w=compact?388:780, h=compact?264:208;
  const values=[[s.contributions,'Contributions',mint],[s.commits,'Commits',gold],[s.active,'Active days',lilac]];
  const meta=[[s.repos,'public repos'],[s.stars,'stars'],[s.pulls,'pull requests']];
  const dates=dateLabel(offset(s.today,-364),true)+' – '+dateLabel(s.today,true);
  let art=compact ? rect(0,0,w,h,'url(#haze)')+at(190,0,skyline(),.59)+rect(190,0,90,123,'url(#shade)')+rect(0,122,w,150,'#101e4b') :
    rect(0,0,441,h,'#102052')+at(440,0,skyline())+stars(438,50,15);
  const left=compact?18:28;
  art+=at(left,23,stroke('M0 1l8 6-8 6m11 1h9',mint,2.6))+text(left+30,39,'GitHub stats',22,cream,700);
  art+=text(left,64,'Last 365 days',14,muted,500);
  art+=compact?text(left,85,'Through '+dateLabel(s.today,true),12,muted):text(132,64,'·   '+dates,14,muted);
  values.forEach(([v,label,c],i)=>{
    let x=left+i*(compact?126:151), y=compact?164:113;
    art+=text(x,y,count(v),compact?31:38,c,700)+text(x,y+22,label,compact?14:16,cream,550);
  });
  art+=stroke('M'+left+' '+(h-51)+'H'+(compact?370:445),'#405388',1);
  const symbols=[
    stroke('M1 15V3q0-2 2-2h10v12H3a2 2 0 0 0 0 4h10v-4M4 4v5',blue,1.7),
    path('M9 0 12 6 18 7 13.5 11.5 14.8 18 9 15 3.2 18 4.5 11.5 0 7 6 6Z',gold),
    stroke('M3 6v6M12 12V7q0-4-5-4m2-2-2 2 2 2',mint,1.7)+circle(3,4,2,mint)+circle(3,14,2,mint)+circle(12,14,2,mint)
  ];
  meta.forEach(([v,label],i)=>{
    const x=left+(compact?[0,136,219]:[0,162,274])[i];
    art+=at(x,h-34,symbols[i],compact?.8:.9)+text(x+(compact?19:23),h-21,count(v)+' '+label,compact?12.5:14,cream,550);
  });
  return card(w,h,'GitHub stats',dates+' — '+values.concat(meta).map(([v,k])=>count(v)+' '+k).join(', '),art);
}

function streak(s) {
  const span=(end,n)=> n<=0?'': n===1 ? dateLabel(end,true) :
    dateLabel(offset(end,1-n),yearOf(offset(end,1-n))!==yearOf(end))+' – '+dateLabel(end,true);
  const daysLabel = n => count(n)+(n===1?' day':' days');
  const last28 = s.recent.reduce((a,b)=>a+b,0);
  const currentEnd = s.days.get(s.today) ? s.today : offset(s.today,-1);
  const currentLabel = span(currentEnd,s.current) || 'Through '+dateLabel(s.today);
  const bestLabel = span(s.bestEnd,s.best);
  const flame=path('M11 0Q22 8 19 16Q25 14 24 10C34 31 12 35 5 28Q-3 20 6 10Q4 16 10 17Q15 12 11 0','url(#sun)')+
    path('M14 16Q23 26 14 30Q7 28 14 16','#ffeca7');
  let art=stars(386,51,13)+at(20,14,flame,.82)+text(54,36,'Contribution streak',20,cream,700);
  for(const [x,n,label,color,range] of [[101,s.current,'Current',mint,currentLabel],[285,s.best,'Longest',gold,bestLabel]]){
    art+=text(x,72,label,14,muted,500,'middle');
    art+=text(x,110,daysLabel(n),31,color,700,'middle');
    art+=text(x,133,range,12.5,cream,500,'middle');
  }
  art+=stroke('M194 60V135M22 152H366','#35487b',1);
  art+=text(22,176,'Last 28 days',13,muted,550)+text(366,176,count(last28)+(last28===1?' contribution':' contributions'),13,cream,550,'end');
  s.recent.forEach((n,i)=>{
    const c=n===0?'#304477':n<3?'#51a6c1':n<6?mint:n<10?gold:'#ff9360';
    art+=rect(22+i*12.4,187,9.5,16,c,2);
  });
  art+=text(22,225,dateLabel(offset(s.today,-27)),12,muted)+text(366,225,dateLabel(s.today),12,muted,500,'end');
  return card(388,244,'Contribution streak',`Current streak of ${daysLabel(s.current)}, ${currentLabel}. Longest streak of ${daysLabel(s.best)}, ${bestLabel}.`,art);
}

function languages(s) {
  const colors=[mint,gold,lilac,'#6ab0ff','#ff897e','#fccbea','#8199c9'];
  const legend=[];
  let art=stars(386,51,13)+at(22,21,stroke('M6 1l-6 7 6 7M19 1l6 7-6 7M15 0l-5 16',mint,2.4))+
    text(56,36,'Most used languages',20,cream,700);
  const radius=58, circumference=2*Math.PI*radius;
  let pos=0;
  art+='<g class="ring" transform="rotate(-90 90 129)">';
  s.share.forEach(({name,fraction},i)=>{
    const pct=(100*fraction).toFixed(1)+'%';
    const len=fraction*circumference;
    art+=circle(90,129,radius,'none',`stroke="${colors[i]}" stroke-width="17" stroke-dasharray="${Math.max(0,len-2.5).toFixed(3)} ${circumference.toFixed(3)}" stroke-dashoffset="${-pos.toFixed(3)}"`);
    pos+=len;
    const y=67+i*22;
    legend.push(circle(187,y-4,4.5,colors[i])+text(201,y,name,name.length>14?11:14,cream,550)+text(364,y,pct,14,colors[i],650,'end'));
  });
  art+='</g>'+text(90,127,(100*s.share[0].fraction).toFixed(1)+'%',24,cream,700,'middle')+
    text(90,148,s.share[0].name,13,mint,600,'middle')+legend.join('');
  art+=text(194,225,'By code size in public repositories, excluding forks',12.5,muted,500,'middle');
  return card(388,244,'Most used languages',s.share.map(({name,fraction})=>name+' '+(fraction*100).toFixed(1)+'%').join(', '),art);
}

export function render(s) {
  return {'stats.svg':overview(s),'stats-compact.svg':overview(s,true),
    'streak.svg':streak(s),'top-langs.svg':languages(s)};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const login=process.env.GITHUB_REPOSITORY_OWNER;
  assert(login && process.env.GH_TOKEN,'Run from the GitHub Actions workflow');
  const summary=summarize(await fetchActivity(login,iso(Date.now())));
  for(const [file,svg] of Object.entries(render(summary)))
    await writeFile(new URL(file,import.meta.url),svg);
}
