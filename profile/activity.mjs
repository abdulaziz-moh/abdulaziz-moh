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

const ink='#0e2029', paper='#fbf7ec', mint='#9ad5c7', gold='#f3b674', muted='#aec4cc', rule='#33505b';
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const text = (x,y,value,size,color=cream,weight=500,anchor='start') =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" text-anchor="${anchor}">${escape(value)}</text>`;
const rect = (x,y,w,h,c,r=0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`;

function card(w,h,title,description,art) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+
    '" viewBox="0 0 '+w+' '+h+'" role="img" aria-labelledby="title desc">\n'+
    '<title id="title">'+escape(title)+'</title><desc id="desc">'+escape(description)+'</desc>\n'+
    rect(0,0,w,h,ink,11)+'<g font-family="Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif" style="font-variant-numeric:tabular-nums">'+art+'</g></svg>\n';
}
const titleLine = title => rect(23,28,19,2,gold)+text(52,36,title,19,paper,650);
const right = (x,y,label,color=muted,size=13) => text(x,y,label,size,color,500,'end');

// Equal-duration bins, aligned to the end of the reporting window.
function bars(values,x,bottom,width,height,space) {
  const max=Math.max(1,...values), step=(width+space)/values.length;
  return values.map((v,i)=>{
    const h=v ? Math.max(2,Math.round(height*v/max)) : 2;
    const fill=!v ? rule : v===max ? gold : mint;
    return rect((x+step*i).toFixed(2),bottom-h,(step-space).toFixed(2),h,fill,1);
  }).join('');
}

function overview(s, compact=false) {
  const w=compact?388:780, h=compact?295:212;
  const values=[[s.contributions,'Contributions'],[s.commits,'Commits'],[s.active,'Active days']];
  const meta=[[s.repos,'Public repos'],[s.stars,'Stars'],[s.pulls,'Pull requests']];
  const dates=dateLabel(offset(s.today,-364),true)+' – '+dateLabel(s.today,true);
  let art=titleLine('GitHub stats');
  if(compact) art+=text(23,59,'Last 365 days   ·   '+dates,13,muted);
  else art+=right(w-23,35,'Last 365 days   ·   '+dates);
  const xs=compact?[23,154,261]:[23,183,318];
  const base=compact?104:99;
  for(const [i,[n,label]] of values.entries()){
    art+=text(xs[i],base,count(n),compact?31:37,i===0?mint:paper,600);
    art+=text(xs[i],base+23,label,14,muted);
  }
  const weeks=Array.from({length:52},(_,i)=>{
    let v=0;
    for(let j=0;j<7;j++) v+=s.days.get(offset(s.today,7*(i-51)-j))||0;
    return v;
  });
  const left=compact?23:466, y=compact?203:122;
  art+=text(left,y-53,'Weekly contributions',13,muted)+right(w-23,y-53,'52 weeks',muted,12);
  art+=bars(weeks,left,y,w-left-23,41,2);
  art+=rect(23,h-66,w-46,1,rule);
  for(const [i,[n,label]] of meta.entries()){
    const x=compact?xs[i]:[23,288,526][i];
    if(compact) art+=text(x,h-34,count(n),20,paper,600)+text(x,h-14,label,13,muted);
    else art+=text(x,h-26,label,15,muted)+right([236,474,757][i],h-25,count(n),paper,22);
  }
  return card(w,h,'GitHub stats',dates+'. '+[...values,...meta].map(([n,label])=>label+' '+count(n)).join(', '),art);
}

function streak(s) {
  const span=(end,n)=>{
    if(!n) return '—';
    if(n===1) return dateLabel(end,true);
    const start=offset(end,1-n);
    return dateLabel(start,yearOf(start)!==yearOf(end))+' – '+dateLabel(end,true);
  };
  const currentEnd=s.days.get(s.today)?s.today:offset(s.today,-1);
  const total=s.recent.reduce((a,b)=>a+b,0);
  const duration=n=>count(n)+(n===1?' day':' days');
  let art=titleLine('Contribution streak');
  for(const [x,n,label,end] of [[23,s.current,'Current',currentEnd],[205,s.best,'Longest',s.bestEnd]]){
    const range=span(end,n);
    art+=text(x,73,label,14,muted)+text(x,110,duration(n),29,label==='Current'?mint:paper,600);
    art+=text(x,133,range,range.length>21?11:12.5,muted);
  }
  art+=rect(23,152,342,1,rule)+text(23,178,'Last 28 days',13,muted);
  art+=right(365,178,count(total)+(total===1?' contribution':' contributions'),paper);
  const daily=Array(28-s.recent.length).fill(0).concat(s.recent);
  art+=bars(daily,23,231,342,39,4);
  art+=text(23,254,dateLabel(offset(s.today,-27)),12.5,muted)+right(365,254,dateLabel(s.today),muted,12.5);
  return card(388,274,'Contribution streak','Current streak '+duration(s.current)+', longest streak '+duration(s.best)+'.',art);
}

function languages(s) {
  let art=titleLine('Most used languages');
  const pct=f=>f>0 && f<.001 ? '<0.1%' : (100*f).toFixed(1)+'%';
  for(const [i,{name,fraction}] of s.share.entries()){
    const y=69+i*26;
    const short=name.length>16 ? name.slice(0,15)+'…' : name;
    art+=text(23,y,short,short.length>12?11:14,paper);
    art+=rect(142,y-8,158,6,rule,2);
    art+=rect(142,y-8,(158*fraction).toFixed(2),6,i===0?gold:mint,2);
    art+=right(365,y,pct(fraction),i===0?gold:paper,14);
  }
  art+=text(23,254,'By code size in public repositories, excluding forks',12.5,muted);
  return card(388,274,'Most used languages',s.share.map(({name,fraction})=>name+' '+pct(fraction)).join(', '),art);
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
