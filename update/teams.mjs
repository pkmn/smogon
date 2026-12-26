#!/usr/bin/env node --no-warnings --experimental-specifier-resolution=node
'use strict';

import sourceMapSupport from 'source-map-support';
sourceMapSupport.install();

// This script scrapes sample team information from threads linked in Pokémon
// Showdown's config/formats.ts and from https://www.smogon.com/dex/ and produces:
//
//   - data/teams/*.json: teams for each supported format, optionally with names
//     and author information.
//   - data/teams/index.json: an index of the [size, compressed size] for each of the
//     format files.

import * as fs from 'fs';
import * as path from 'path';
import {fileURLToPath} from 'url';
import * as util from 'util';
import * as zlib from 'zlib';
const gzip = util.promisify(zlib.gzip);

import {Team} from '@pkmn/sets';
import {Dex, TeamValidator, toID} from '@pkmn/sim';
import {JSDOM} from 'jsdom';
import stringify from 'json-stringify-pretty-compact';
import {Analyses} from 'smogon';
import ts from 'typescript';
import * as wrapr from 'wrapr';

if (!process.env.SMOGON_TOKEN) {
  console.error('SMOGON_TOKEN must be set');
  process.exit(1);
}

const wrap = process.env.NODE_ENV === 'development'
  ? fn => wrapr.retrying(wrapr.throttling(fn, 5, 1000), 3, 2000)
  : fn => wrapr.retrying(wrapr.throttling(fn, 1, 2000), 10, 10000);

// pokepast.es chokes if we don't throttle
const request = wrap(async url => {
  const response = await fetch(url);
  if (!response.ok) {
    console.error(url, response.status);
    throw new Error(response.status);
  }
  const text = await response.text();
  return JSON.parse(text.startsWith(']') ? text.slice(1) : text);
});

const rpc = wrapr.retrying(wrapr.throttling(async ({endpoint, body}) => {
  const response = await fetch(`${Analyses.URL}_rpc/${endpoint}`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    console.error(endpoint, body, response.status);
    throw new Error(response.status);
  }
  return response.json();
}, 20, 1000), 5, 2000);

const forum = wrap(async url => {
  const clean = url.split('#')[0];
  let response;
  let location = clean;
  while (location) {
    const u = new URL(location, clean);
    u.hash = '';
    u.searchParams.set('__scraper-token', process.env.SMOGON_TOKEN);
    response = await fetch(u, {redirect: 'manual'});
    location = response.headers.get('location');
  }
  if (!response.ok) {
    console.error(url, response.status);
    throw new Error(response.status);
  }
  return response.text();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(__dirname, '../data');

for (const file of fs.readdirSync(path.join(DATA, 'teams'))) {
  if (file === 'index.md') continue;
  fs.unlinkSync(path.join(DATA, 'teams', file));
}

const SMOGON = 'https://www.smogon.com/roa/';
const SHOWDOWN =
  'https://raw.githubusercontent.com/smogon/pokemon-showdown/master/config/formats.ts';

const POST = /(?:posts\/|#?post-)(\d+)\/?$/;
const POKEPASTES = /^https?:\/\/pokepast\.es\/([0-9a-f]+)\/?$/;
const PSIM = /^https?:\/\/psim\.us\/t\/([0-9]+)(?:-([0-9a-z]+))?\/?$/;
const SAMPLE = /sample/i;
const BY = /(.*)(?: \(by (.*)\)| (?:submitted )?by (.*)| \[(.*)\]$|, (.*)$| - ([^-]*)$)/;
const UNTITLED = /Untitled \d+/;
const GUEST = /Guest \d+/;
const ARCHIVE =
  /\b(?:archiv\w*|old|outdated|past|previous|changelog|compendium|example|history|viability|vr|speed)\b/i;

const FORMATS = {
  ag: 'anythinggoes',
  bh: 'balancedhackmons',
  doubles: 'doublesou',
  dwou: 'dreamworldou',
  inh: 'inheritance',
  lgpeou: 'letsgoou',
  nintendocup1997: 'nc1997',
  nintendocup1998: 'nc1998',
  nintendocup1999: 'nc1999',
  pic: 'partnersincrime',
  uber: 'ubers',
  '2v2': '2v2doubles',
};

const FALLBACKS = {
  gen9championsou: 'https://www.smogon.com/forums/threads/champions-ou-sample-teams.3783102/',
  gen9championsuu:
    'https://www.smogon.com/forums/threads/champions-uu-resources-speed-tiers-updated.3782976/#post-10971786',
};

const IGNORE = [
  // Multiple formats within a single post
  'https://www.smogon.com/forums/threads/3753816/',
  'https://www.smogon.com/forums/threads/battle-stadium-singles-sample-teams-all-gens.3746122/',
  'https://www.smogon.com/forums/threads/bw-vgc-2011-2013.3771894/',
];

(async () => {
  // @pkmn/sim doesn't include the sample thread information because it prunes the data files so we
  // need to fetch the formats directly from source and query Smogon's dex API for the sample team
  // resource URLs. The main concern here is that upstream will be ahead of @pkmn/sim most of the
  // time so the format being used for validations may be incorrect - this is kind of unavoidable
  // because even if we could "pin" the thread URLs by using a @pkmn/sim version the *data* in the
  // thread (which is what actually matters) is always going to be volatile
  let data;
  {
    const source = await (await fetch(SHOWDOWN)).text();
    const options = {compilerOptions: {module: ts.ModuleKind.CommonJS}};
    const result = ts.transpileModule(source, options);
    const exports = {};
    eval(result.outputText);
    data = exports.Formats;
  }

  const formats = {};
  const mods = {};
  const ignored = new Set();
  const seen = new Set();
  for (const f of data) {
    if (!f.name || f.team) continue;
    const dex = await getMod(f.mod);
    if (!dex) continue;
    const format = dex.formats.get(f.name);
    mods[format.id] = dex;
    const url = `https://www.smogon.com/dex/api/formats/by-ps-name/${format.id}`;
    const resources = (await (await fetch(url)).json())?.resources;
    let thread;
    if (resources) {
      for (const r of resources) {
        if (SAMPLE.test(r.resource_name)) {
          thread = r.url;
          break;
        }
      }
    }
    thread ||= FALLBACKS[format.id];
    if (!thread || thread.startsWith(SMOGON) || thread.startsWith(Analyses.URL) ||
        seen.has(thread)) {
      continue;
    }
    if (IGNORE.includes(thread)) {
      ignored.add(thread);
      continue;
    }
    seen.add(thread);
    if (!format.exists) {
      console.error(`Missing format '${format.name}'`);
      format.effectType = 'Format';
      format.gen = dex.gen;
      format.mod = dex.currentMod;
    }
    formats[format.id] = scrapeThread(dex, format, thread);
  }

  if (ignored.size !== IGNORE.length) {
    const msg = `${Array.from(ignored).sort().join('\n')}\n\nvs.\n\n${IGNORE.sort().join('\n')}`;
    throw new Error(`Mismatched ignored URLs:\n\n${msg}`);
  }

  const dexTeams = {};
  for (let i = 0; i <= 9; i++) {
    const gen = Analyses.gen(i === 0 ? 'champions' : i);
    const entries = await rpc({endpoint: 'dump-teams', body: {gen}});
    const details = await Promise.all(entries.map(async entry => ({
      short_id: entry.short_id,
      gen,
      detail: await rpc({endpoint: 'dump-team', body: {gen, short_id: entry.short_id}}),
    })));
    for (const item of details) {
      const tier = toID(item.detail.format);
      const id = FORMATS[tier] || tier;
      const f = i === 0
        ? (id.startsWith('champions') ? `gen9${id}` : `gen9champions${id}`)
        : `gen${i}${id}`;
      (dexTeams[f] ||= []).push(item);
    }
  }

  for (const [f, items] of Object.entries(dexTeams)) {
    const mod = f.startsWith('gen9champions') ? 'champions' : f.slice(0, 4);
    const dex = mods[f] ?? await getMod(mod);
    if (!dex) continue;
    const format = dex.formats.get(f);
    if (!format.exists) {
      console.error(`Missing format '${format.name}'`);
      format.effectType = 'Format';
      format.gen = dex.gen;
      format.mod = dex.currentMod;
    }

    // Awkward because of concurrency, but we ultimately want to be able to dedupe the team info in
    // case both the threads and the Smogon dex have the same data (which honestly should be
    // common but realistically one or both are going to be out of date)
    const existing = await formats[format.id] ?? [];
    const teams = scrapeDex(dex, format, items, existing);
    if (teams.length) {
      formats[format.id] = Promise.resolve([...existing, ...teams]);
    }
  }

  const sorted = {};
  for (const key of Object.keys(formats).sort()) {
    const teams = await formats[key];
    if (teams.length) sorted[key] = await serialize(teams, `teams/${key}.json`);
  }
  fs.writeFileSync(path.join(DATA, 'teams/index.json'), stringify(sorted));
})().catch(err => {
  console.error(err);
  process.exit(1);
});

async function getMod(mod = 'gen9') {
  if (mod in Dex.dexes) return Dex.mod(mod);
  try {
    if (mod === 'gen9predlc' && !('gen9dlc1' in Dex.dexes)) {
      Dex.mod('gen9dlc1', await import('@pkmn/mods/gen9dlc1'));
    }
    return Dex.mod(mod, await import(`@pkmn/mods/${mod}`));
  } catch {
    return undefined;
  }
}

function scrapeDex(dex, format, items, existing) {
  const teams = [];

  const validator = new TeamValidator(format, dex);

  // Avoid adding teams which were already scraped from threads
  const seen = new Map();
  for (const t of existing) seen.set(JSON.stringify(t.data), t);

  for (const {gen, short_id, detail} of items) {
    let team = detail.parts.flatMap(p => p.movesets)
      .map(ms => toSet(ms, dex))
      .filter(s => s.moves?.length);
    if (team.length !== (validator.ruleTable?.maxTeamSize ?? 6)) continue;
    try {
      team = clean(dex, validator, team);
    } catch (e) {
      const url = `${Analyses.URL}${gen}/teams/${short_id}/${detail.slug}/`;
      console.error(`Failed to parse team from dex (${url})\n`, e);
      continue;
    }

    let name = detail.name?.trim() || undefined;
    let author = detail.by?.length
      ? detail.by.map(b => b.username).join(', ')
      : undefined;
    if (name && !author) {
      // There's really no consistency with respect to distinguishing the author from the team name
      // but we make a best-effort attempt to do so
      const m = BY.exec(name);
      if (m) {
        name = m[1];
        author = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6];
      }
    }

    const key = JSON.stringify(team);
    const prev = seen.get(key);
    if (prev) {
      prev.name ||= name;
      prev.author ||= author;
      continue;
    }

    const entry = {name, author, data: team};
    seen.set(key, entry);
    teams.push(entry);
  }

  return teams;
}

function toSet(ms, dex) {
  // Match the property insertion order of Team.import so JSON.stringify deduplication matches
  const set = {
    name: '',
    species: ms.pokemon,
    gender: ms.gender && ms.gender !== 'DC' ? ms.gender : '',
  };
  const item = ms.items[0];
  if (item && item !== 'No Item') set.item = item;
  if (ms.abilities[0]) set.ability = ms.abilities[0];
  if (ms.levels[0]) set.level = ms.levels[0];
  if (ms.shiny) set.shiny = true;
  if (ms.happiness !== null && ms.happiness !== undefined) set.happiness = ms.happiness;
  if (ms.teratypes[0]) set.teraType = ms.teratypes[0];
  const base = dex.gen >= 3 ? 0 : 252;
  if (ms.evconfigs[0] && Object.values(ms.evconfigs[0]).some(v => v !== base)) {
    set.evs = {...ms.evconfigs[0]};
  }
  if (ms.natures[0]) set.nature = ms.natures[0];
  if (ms.ivconfigs[0] && Object.values(ms.ivconfigs[0]).some(v => v !== 31)) {
    set.ivs = {...ms.ivconfigs[0]};
  }
  set.moves = ms.moveslots
    .filter(s => s.length)
    .map(s => s[0].type ? `${s[0].move} ${s[0].type}` : s[0].move);
  return set;
}

async function scrapeThread(dex, format, url) {
  const document = new JSDOM(await forum(url)).window.document;

  const validator = new TeamValidator(format, dex);

  let teams = [];
  // Some sample team links are to one specific post (yay!) whereas others are to a thread. In the
  // latter case we need to hunt through the posts one-by-one to figure out which one "looks" like
  // it has data. The main confounder are some threads which list an "example" team in the OP to
  // demonstrate the format - to combat this we use the heuristic that if there's only one team in a
  // post then we keep looking.
  //
  // Upstream maintainers could help a lot here by *always* linking to a singular post...
  let target = undefined;
  const m = POST.exec(url);
  if (m) {
    target = document.getElementById(`post-${m[1]}`)?.parentElement;
    if (target) teams = await scrapeTeams(target, dex, validator, url);
  }
  if (teams.length <= 1) {
    for (const post of document.getElementsByClassName('message-body')) {
      if (post === target) continue;
      teams = await scrapeTeams(post, dex, validator, url);
      if (teams.length > 1) break;
    }
  }
  if (!teams.length) console.error(`No teams found at ${url}`);
  return teams;
}

async function scrapeTeams(post, dex, validator, url) {
  let teams = [];
  const seen = new Set();

  // Some threads have a raw pokepast.es link but also link the sprites or name of the team so we
  // need to dedupe the URLs to avoid fetching them multiple times
  const fetched = new Set();
  for (const skipArchive of [false, true]) {
    for (const a of post.getElementsByTagName('a')) {
      if (spoiler(a, skipArchive)) continue;
      let link;
      let m = POKEPASTES.exec(a.href);
      if (m) {
        link = `https://pokepast.es/${m[1]}/json`;
      } else if ((m = PSIM.exec(a.href))) {
        link = `https://teams.pokemonshowdown.com/api/getteam?teamid=${m[1]}${
          m[2] ? `&password=${m[2]}` : ''
        }&full=1`;
      } else {
        continue;
      }
      if (fetched.has(link)) continue;
      fetched.add(link);
      const json = await request(link);

      try {
        const data = parse(json.paste ?? json.team, dex, validator);
        if (!data) continue;
        const key = JSON.stringify(data);
        if (seen.has(key)) continue;
        seen.add(key);
        // Regrettably, the author and title here is *not* guaranteed to match the "true" author and
        // title specified in the body of the sample teams threads. Actually parsing this data out
        // of the post itself is kind of a fool's errand given how difficult it is to reconcile the
        // vastly inconsistent formatting used by each subcommunity --- curators concerned with
        // misattribution should work to fix the problem at the source instead of here ("GIGO")
        const author = json.author ?? json.ownerid;
        teams.push({
          name: (!json.title || UNTITLED.test(json.title)) ? undefined : json.title,
          author: (!author || GUEST.test(author)) ? undefined : author,
          data,
        });
      } catch (e) {
        console.error(`Failed to parse team from ${link} (${url})\n`, e);
      }
    }
    if (teams.length > 1) return teams;
  }

  teams = [];
  seen.clear();
  for (const block of post.querySelectorAll('details > div')) {
    if (block.querySelector('details') || spoiler(block, true)) continue;
    try {
      const data = parse(block.textContent, dex, validator);
      if (!data) continue;
      const key = JSON.stringify(data);
      if (seen.has(key)) continue;
      seen.add(key);
      teams.push({name: undefined, author: undefined, data});
    } catch (e) {
      console.error(`Failed to parse team from importable (${url})\n`, e);
    }
  }

  return teams;
}

function spoiler(e, skipArchive = false) {
  while ((e = e.parentElement)) {
    if (e.tagName === 'DETAILS') {
      if (!skipArchive) return true;
      const summary = e.querySelector(':scope > summary');
      if (summary && ARCHIVE.test(summary.textContent)) return true;
    }
  }
  return false;
}

function parse(s, dex, validator) {
  // Typically paragraphs of prose tend to get parsed by the team importer as having too many team
  // members or multiple moves etc. Some basic sanity checking on the "shape" of the team up front
  // allows us to fairly liberally attempt to parse every code block without getting lots of errors
  // from the team validator later on.
  let team;
  try {
    team = Team.import(s)?.team.filter(set => set.moves?.length);
  } catch (e) {
    return undefined;
  }
  if (team?.length !== (validator?.ruleTable?.maxTeamSize ?? 6)) return undefined;

  return clean(dex, validator, team);
}

function clean(dex, validator, team) {
  team = team.map(set => fixSet(dex, set));
  const errors = validator?.validateTeam(team);
  // if (errors) throw new Error(`Invalid team:\n\n${s.trim()}\n\n===\n\n${errors.join('\n -' )}\n`);
  if (errors) throw new Error(errors.join('\n'));
  // the team validator will randomly assign a gender if we don't - use gen 2 rules
  if (dex.gen >= 2) {
    for (const set of team) {
      if (!['M', 'F'].includes(set.gender)) {
        const species = dex.species.get(set.species);
        const atkDV = Math.floor((set.ivs?.atk || 31) / 2);
        const expectedGender = atkDV >= (species.genderRatio.F * 16) ? 'M' : 'F';
        set.gender = species.gender || expectedGender;
      }
    }
  }
  const level = validator?.ruleTable?.adjustLevel || validator?.ruleTable?.defaultLevel;
  return Team.canonicalize(team, dex).map(s => pretty(dex, s, level));
}

function fixSet(dex, set) {
  const species = dex.species.get(set.species);

  // TODO: remove hardcode when no longer eventOnly
  if (['gougingfire', 'ragingbolt', 'ironcrown', 'ironboulder'].includes(species.id)) {
    set.ivs = {hp: 20, atk: 20, def: 20, spa: 20, spd: 20, spe: 20};
  }

  // authors don't seem to realize you can't slash options into an export like you can an analysis
  set.ability = set.ability?.split('/')[0].trim();
  set.item = set.item?.split('/')[0].trim();
  set.moves = set.moves?.map(m => m.split('/')[0].trim());
  set.teraType = set.teraType?.split('/')[0].trim();

  if (['none', 'noability'].includes(toID(set.ability))) set.ability = undefined;

  // validating with {removeNicknames: true} still complains about name length -_-
  set.name = undefined;

  return set;
}

function pretty(dex, set, level) {
  const base = dex.gen >= 3 ? 0 : 252;

  let count = 0;
  const ivs = {};
  for (const iv in set.ivs) {
    if (set.ivs[iv] === 31) continue;
    ivs[iv] = set.ivs[iv];
    count++;
  }
  set.ivs = count > 0 ? ivs : undefined;

  count = 0;
  const evs = {};
  for (const ev in set.evs) {
    if (set.evs[ev] === base) continue;
    evs[ev] = set.evs[ev];
    count++;
  }
  set.evs = count > 0 ? evs : undefined;

  if (set.level === level) set.level = undefined;

  set.species = dex.species.get(set.species).name;
  set.moves = set.moves.map(m => dex.moves.get(m).name);
  if (set.item) set.item = dex.items.get(set.item).name;
  if (set.ability) {
    set.ability = set.ability === 'noability' ? undefined : dex.abilities.get(set.ability).name;
  }
  if (set.nature) set.nature = dex.natures.get(set.nature).name;

  return set;
}

async function serialize(data, file) {
  // NOTE: This pretty stringify will result in ~10% larger files, though we don't care because
  // this will amount to significantly less after gzip and we want to have meaningful diffs
  const json = stringify(data, {maxLength: 400});
  await fs.promises.writeFile(path.join(DATA, file), json);
  const compressed = await gzip(json);
  return [json.length, compressed.length];
}
