import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { albums } from './places.js';
import { editAlbum } from './journal-actions.js';

function invalidImage(message) { throw Object.assign(new Error(message),{status:400}); }

async function writePreview(input, file) {
  await sharp(input).resize({width:768,height:768,fit:'inside',withoutEnlargement:true})
    .webp({quality:76}).toFile(file);
}

async function saveManifest(manifest, journal) {
  const temp = manifest+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,JSON.stringify(journal,null,2)+'\n');
    await rename(temp,manifest);
  } finally {
    await rm(temp,{force:true}).catch(()=>{});
  }
}

export function journalPlugin() {
  return {name:'local-travel-journal',async configureServer(server) {
    const root = join(server.config.publicDir,'travel-journal');
    const manifest = join(root,'index.json');
    // Upgrade previously uploaded photos before accepting edits to the journal.
    const journal = JSON.parse(await readFile(manifest,'utf8'));
    let upgraded = false;
    for (const [place,entry] of Object.entries(journal)) {
      for (const photo of entry.photos ?? []) {
        if (photo.preview || !/^[\w-]+$/.test(place)) continue;
        const filename = photo.file?.split('/').pop();
        if (!/^[a-f\d-]{36}\.webp$/.test(filename) || photo.file !== 'travel-journal/'+place+'/'+filename) continue;
        const preview = filename.replace('.webp','-preview.webp');
        try {
          await writePreview(join(root,place,filename),join(root,place,preview));
          photo.preview = 'travel-journal/'+place+'/'+preview;
          upgraded = true;
        } catch (error) { server.config.logger.warn('相册预览生成失败 '+filename+' '+error.message); }
      }
    }
    if (upgraded) await saveManifest(manifest,journal);
    // This directory is excluded from Vite's watcher to keep open albums on screen.
    // Serve generated images from disk even when they were added after Vite started.
    server.middlewares.use(server.config.base+'travel-journal',async(req,res,next)=>{
      if(req.method!=='GET' && req.method!=='HEAD')return next();
      const path=(req.url ?? '').split('?')[0];
      if(path==='/index.json'){
        try{
          const json=await readFile(manifest);
          res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
          res.end(req.method==='HEAD'?undefined:json);
        }catch(error){next(error);}
        return;
      }
      if(!path.endsWith('.webp'))return next();
      const match=/^\/([\w-]+)\/([a-f\d-]{36}(?:-preview)?\.webp)$/.exec(path);
      if(!match || !Object.hasOwn(albums,match[1])){res.writeHead(404);res.end();return;}
      try{
        const image=await readFile(join(root,match[1],match[2]));
        res.writeHead(200,{'Content-Type':'image/webp','Content-Length':image.length,'Cache-Control':'private, max-age=31536000, immutable'});
        res.end(req.method==='HEAD'?undefined:image);
      }catch(error){
        if(error.code!=='ENOENT')return next(error);
        res.writeHead(404);res.end();
      }
    });
    // Edits use an HTTP response to update their own bubble. Asset writes must not reload other open bubbles.
    let queue = Promise.resolve();
    async function save(place,form) {
      const journal = JSON.parse(await readFile(manifest,'utf8'));
      const entry = journal[place] ??= {people:[],photos:[],comments:[],hidden:[]};
      const action=form.get('action');
      const id=randomUUID();
      const created = [];
      const obsolete = [];
      async function imageAsset(file,edge) {
        if (!file?.size || typeof file.arrayBuffer !== 'function') invalidImage('请选择图片');
        let img;
        try {
          img = await sharp(Buffer.from(await file.arrayBuffer()),{limitInputPixels:100_000_000})
            .autoOrient().resize({width:edge,height:edge,fit:'inside',withoutEnlargement:true})
            .webp({quality:88}).toBuffer({resolveWithObject:true});
        } catch {invalidImage('这张图片无法读取，请选择 JPG、PNG 或 WebP');}
        await mkdir(join(root,place),{recursive:true});
        const filename = join(root,place,id+'.webp');
        created.push(filename);
        await writeFile(filename,img.data);
        const asset = {file:'travel-journal/'+place+'/'+id+'.webp',width:img.info.width,height:img.info.height};
        if (action==='photo' || action==='legacy') {
          const preview = id+'-preview.webp';
          created.push(join(root,place,preview));
          await writePreview(img.data,join(root,place,preview));
          asset.preview = 'travel-journal/'+place+'/'+preview;
        }
        return asset;
      }
      try {
        await editAlbum(place,entry,form,{
          id,imageAsset,
          legacyId:async(file,oldId)=>'legacy-'+createHash('sha256').update(Buffer.from(await file.arrayBuffer())).update(oldId).digest('hex'),
          removeAsset:file=>obsolete.push(join(root,place,file.split('/').pop())),
        });
        await saveManifest(manifest,journal);
      } catch (error) {
        for (const file of created) await rm(file,{force:true}).catch(()=>{});
        throw error;
      }
      for (const file of obsolete) await rm(file,{force:true}).catch(error=>server.config.logger.warn(error.message));
      return entry;
    }
    server.middlewares.use('/api/travel-journal',async(req,res)=>{
      const respond=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
      try {
        if (req.method!=='POST') return respond(405,{error:'请使用相册编辑按钮'});
        const origin = new URL(req.headers.origin ?? 'about:blank');
        if (!['localhost','127.0.0.1','[::1]'].includes(origin.hostname) || origin.host!==req.headers.host) return respond(403,{error:'请从本机项目打开'});
        const place = (req.url ?? '').slice(1);
        if (!Object.hasOwn(albums,place)) return respond(404,{error:'未知地点'});
        const chunks=[];let size=0;
        for await (const chunk of req) {
          size+=chunk.length;
          if (size>80*1024*1024) return respond(413,{error:'单张图片请小于 80 MB'});
          chunks.push(chunk);
        }
        const form = await new Response(Buffer.concat(chunks),{headers:{'Content-Type':req.headers['content-type'] ?? ''}}).formData();
        const result=queue.then(()=>save(place,form));
        queue=result.catch(()=>{});
        respond(200,await result);
      } catch (error) { respond(error.status ?? 500,{error:error.status ? error.message : '项目写入失败，请检查文件与磁盘空间'}); }
    });
  }};
}
