import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shippedAgents = {
  'agent-expert.md': 'd76ded032ea9785e1abe533f6667a85bb6237152bd56af3302fd7b5d09cc68dc',
  'app-validator.md': '6d9a94244a142787f4fd25559fd48dae7d201e1fcc51e3fd7632260deb7e7cf8',
  'bug-hunt.md': '32acea69d1efe105efc42cc94dbd9835aac05939428abcb82c8401e4f269d181',
  'builder-design.md': 'e237a76a39a40af930fa43e35706bf4e527f8381ed546216e46a600c8772a383',
  'builder-heavy-design.md': 'e2ae67ee5f7cd3af5480e38bba589e2f2b77eebcd3cccf1d0c4c57d63a926b4d',
  'builder-heavy.md': '411fde119d7755a91a81b14347dfb9e924f5de7bea0110ba4abdc4cf9a2efe4a',
  'builder-home.md': 'a566f6844b33bf10546131107137e594010da1fa3eac7fe2b0740fcec4f0012c',
  'builder-light.md': '80ba0c12b625920e36f10306b88071f16180f9e6b5bcb9a0e04903049ef6e910',
  'deep-research-auditor.md': '463343498364429eb6b2f7e0ce78a5f53528238c6325dd9e75b50916014b9591',
  'deep-research-creative.md': 'aa6a1e7c145e5b4a16376348a22a91fcba8272828ef16f55e1900c4b82789b7e',
  'deep-research-critical.md': '065f6abbae79fda51e4f9a8723eb12d6fa293955881199b5beda5673dc2c1c89',
  'deep-research-data.md': '238583575ae7b6fb6f414106427ac12b231ba97abd02de7c3b03d8b51de4bd3a',
  'deep-research-explorer.md': 'b1401eb0ab02f68b1866cf82b1b5d14a1adc5093ac2b9a17faf9dac6378023bc',
  'deep-research-methodical.md': '5fd3f88c56a38739a3dd1044bb13888f86bd5fdb0e5dd54283e0ec1b76571d3f',
  'deep-research-skeptical.md': '1ef9437f619ee4a20f8fc553aaab74d5483c604c8d68e962a2f4840d689e93e8',
  'pi-steward.md': '27060066404b14664cd47d713bf034d3421697ab71e78af54a5c4463f39b5d0f',
  'plan-briefer-fable.md': 'f33d99ba3aabc73fef7ee25f8ba398a67c7760b30896d7e32ce93dcfa5504d39',
  'plan-briefer-gpt55.md': '99a27b44d2794a5f284ac4cdabc86a4647a2507e901953c970e0b33d301053d2',
  'plan-briefer.md': 'e1ac2569a15b3e0732240961af9dd93a25797acdd70ce6383cc89d571ea38586',
  'planner.md': '6425aa9d0c4a74932b8d4eb05e26cf3c77ab9ced3397bb68d4eec6d763c95e23',
  'reviewer-edge-cases.md': '65e432fdb9e298a3a749aa1e85e3fb4ce6b142f80e35feb3901b680b69977a9a',
  'reviewer-security.md': '6299207495e32bd30eeab79191c34a7522ff5f712a8907d8224ddc3d1ab16ee0',
  'reviewer-simplicity.md': 'c826cbaba6138a2a79b4f8cfb5e5aea2dec3cef3126b6fa054d6d09723f3ce7f',
  'reviewer-ux.md': 'eceef4aa38d645191406421bb81f74e24271fbb64690ebbcc43dc5ca5c606327',
  'seo-content-writer-home.md': '7c92c117371ea327ad3297eab22bfc341e00e62d09b4bccd555c667c1a2f5342',
  'seo-content-writer.md': '99d8f5d4c8732a7a3f6fe285d37f223ff5329cc0c3055ffd143819999f67f4ce',
  'validator-home.md': '49b5ed1b1f1ccc62ef12f170072754d79281e090d6553fe8a9dabab07b40d105',
  'website-creative.md': '2153213193b98e73b7b08f2b68cbf2ee507a747fa28d04a54f6c05a892ed24b0',
  'website-designer.md': '7bf186bb1eaf8f31fa80cb0f22ed5faab12040aa8a49fe313f03faa248859a8d',
  'website-home-designer.md': 'bbf39f84f0411af127f6f8c012e0c2b9a2b4e43005f5ef050132dc6341398d88',
  'website-home-planner.md': 'c6c140d9a0f4caac40cbe615ebc60ba0d1a83c772f41acd34505e5e5332459c4',
  'website-polisher-home.md': 'de896c7f04ac40b6611f2e9a8df889bf2f4cf07be471ec0bce2f9938490d77ec',
  'website-polisher.md': 'cebc0eccf17d0efdd35f59623ab94f136305353552fd07352bca43047f793db4',
};

const shippedSkills = {
  'agent-guide': '2244a6820e897fd2b16e7502f62992797558f5d42899fab35599a28d6f296f97',
  builder: 'fc85b28e7c2847034eb8a7fcf1c2cff8e33c65c0e84fa1e19e7f6c19cbf0529d',
  scout: '455eecce986026496d348f435e9f60876d0d41165187891651f75f8369cf2d86',
  planner: '66e2d564903c8e8238d256ea79f7a5cce209eda67675cddbf4eb0985c9bc70db',
  'plan-heavy': 'b4a303359d13111432764195f42ee04365a3a507b95fe1d7c583bc9d718537f1',
  'grill-me': 'ac4fa7d291b9f017a3d64fb6a90099d7f9871f4f427859df289edf8d462f9831',
  grilling: 'fa5c1e5ee76b1c8f1ae56101f52c9e239de75d5c578adc61227b92d10b7e52ef',
  'team-review': '778b1ea1df846c9666703eb07e6d2b36e590c08dc1f3e80a5f008f0a397e8ae6',
  'app-validator': 'd70f56cfdf09f5b2c373a6c767f407e4832bcc51ce1636bd391dcb314088612e',
  'proposta-de-design': '2d3b3a0d1858220cfaae262a76a6e05d48bd4043a4a87769e0d7c50263c6bf03',
  deslop: '66a04e1fd40e81db708b07ef884f8883ed2da67284436c41f481010763225fff',
  'design-catalog': 'c07ec10ecc27a462f28529889a20fcbb3e8555cd955f12935b83ead112ac7ccc',
  'design-extractor': '73dbd75af9e4434820dbd212b12fddb4f94941775103eed0c126ac1e53af1f52',
  'creative-catalog': '63732fb8de50cb203085fec4a770f7c703316b7e72cee693eafabdb19f1a3181',
  'creative-toolkit': 'd6d805d72406bafb560bc24ac673b8f1fe92ff42d599604ca0ba5dec6c7db629',
  'website-home-preview': '8ce1242794e76426cfa852066dc695924ca8a70617185b379e8bd818844f65c9',
  'website-pipeline': '27483bb963c9fe6b9af79dd3fa2ecbd623518aa99e6ad13098054450d3a0098f',
  'website-stack': 'eb3581885ecc4a544b2272782ceffe65f413a3ff59eb4efe9a048b5facb94e9d',
};

const retainedAgents = new Set(['builder.md', 'scout.md', 'validator.md', 'qa.md', 'general-purpose.md']);

function hashFile(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isRealDirectory(directory) {
  try {
    return fs.lstatSync(directory).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function planRetirements(sourceRoot, destinationRoot) {
  const planned = [];
  const sourceAgents = path.join(sourceRoot, 'agents');
  const destinationAgents = path.join(destinationRoot, 'agents');
  if (!isRealDirectory(sourceAgents) || !isRealDirectory(destinationAgents)) throw new Error('Agent source and destination must be real directories');
  for (const [name, hash] of Object.entries(shippedAgents)) {
    if (retainedAgents.has(name) || fs.existsSync(path.join(sourceAgents, name))) continue;
    const file = path.join(destinationAgents, name);
    try {
      if (fs.lstatSync(file).isFile() && hashFile(file) === hash) planned.push({ kind: 'agents', name, file });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const sourceSkills = path.join(sourceRoot, 'skills');
  const destinationSkills = path.join(destinationRoot, 'skills');
  if (!isRealDirectory(sourceSkills) || !isRealDirectory(destinationSkills)) throw new Error('Skill source and destination must be real directories');
  for (const [name, hash] of Object.entries(shippedSkills)) {
    if (fs.existsSync(path.join(sourceSkills, name, 'SKILL.md'))) continue;
    const directory = path.join(destinationSkills, name);
    const entrypoint = path.join(directory, 'SKILL.md');
    try {
      if (fs.lstatSync(directory).isDirectory() && fs.lstatSync(entrypoint).isFile() && hashFile(entrypoint) === hash) {
        planned.push({ kind: 'skills', name: path.join(name, 'SKILL.md'), file: entrypoint });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return planned;
}

export function retireManagedEntryPoints(sourceRoot, destinationRoot) {
  const source = path.resolve(sourceRoot);
  const destination = path.resolve(destinationRoot);
  if (source === destination) return [];
  const planned = planRetirements(source, destination);
  if (!planned.length) return [];
  const archiveParent = path.join(destination, 'retired-managed-entrypoints');
  fs.mkdirSync(archiveParent, { recursive: true });
  const archive = path.join(archiveParent, `${new Date().toISOString().replaceAll(':', '-')}-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(archive);
  const moved = [];
  try {
    for (const item of planned) {
      const archivedPath = path.join(archive, item.kind, item.name);
      fs.mkdirSync(path.dirname(archivedPath), { recursive: true });
      fs.renameSync(item.file, archivedPath);
      moved.push({ ...item, archivedPath });
    }
  } catch (error) {
    for (const item of moved.reverse()) {
      if (!fs.existsSync(item.file)) fs.renameSync(item.archivedPath, item.file);
    }
    throw error;
  }
  return moved.map(({ kind, name }) => `${kind}/${name}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [sourceRoot, destinationRoot] = process.argv.slice(2);
  if (!sourceRoot || !destinationRoot) throw new Error('Usage: node retire-managed-entrypoints.mjs <source-root> <destination-root>');
  const retired = retireManagedEntryPoints(sourceRoot, destinationRoot);
  for (const entry of retired) console.log(`Archived ${entry}`);
}
