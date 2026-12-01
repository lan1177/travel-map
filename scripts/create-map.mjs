import { copyFile, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const template = await realpath(fileURLToPath(new URL('../', import.meta.url)));

async function createMap(destination) {
  const requested = resolve(destination);
  const target = join(await realpath(dirname(requested)), basename(requested));
  if (target === template || target.startsWith(template + sep)) {
    throw new Error('请选择已安装模板以外的工作目录。');
  }

  const catalog = JSON.parse(await readFile(join(template, 'data/destinations.json'), 'utf8'));
  const files = [
    '.gitignore', 'LICENSE', 'index.html', 'package.json', 'package-lock.json',
    'home-layout.json', 'globe-style.json', 'data/destinations.json',
    'data/ne_110m_coastline.geojson', 'data/ne_110m_lakes.geojson', 'data/ne_110m_land.geojson',
    'scripts/check-data.mjs', 'scripts/import-photos.mjs', 'public/place-mark.svg', 'public/replay/ufo.webp',
    '.agents/skills/travel-map/SKILL.md',
  ];
  for (const file of await readdir(template, { withFileTypes: true })) {
    if (file.isFile() && /\.(js|css)$/.test(file.name)) files.push(file.name);
  }
  for (const { items } of catalog) {
    for (const { art } of items) {
      if (!/^wishes\/[a-z0-9-]+\.webp$/.test(art)) throw new Error('模板地点图像路径无效：' + art);
      files.push('public/' + art);
    }
  }
  for (const dir of ['public/vendor', '.agents/skills/travel-map/references']) {
    for (const file of await readdir(join(template, dir), { recursive: true, withFileTypes: true })) {
      if (file.isFile() && !file.name.startsWith('.')) {
        files.push(join(file.parentPath, file.name).slice(template.length + 1));
      }
    }
  }

  // Reserve a new directory exclusively before writing or cleaning up a partial copy.
  await mkdir(target);
  try {
    for (const file of new Set(files)) {
      await mkdir(dirname(join(target, file)), { recursive: true });
      await copyFile(join(template, file), join(target, file));
    }
    await mkdir(join(target, 'public/travel-journal'));
    await writeFile(join(target, 'public/travel-journal/index.json'), '{}\n');
    await writeFile(join(target, 'data/trips.json'), '[]\n');
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  console.log('地图已创建：' + target);
}

try {
  if (process.argv.length !== 3) throw new Error('用法：node scripts/create-map.mjs <新目录>');
  await createMap(process.argv[2]);
} catch (error) {
  console.error(error.code === 'EEXIST' ? '目标目录已存在，请选择一个新目录。' : error.message);
  process.exitCode = 1;
}
