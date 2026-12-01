import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { albums } from './places.js';
import { portraits, stationAlbum } from './journal-data.js';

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

function invalid(message) { throw Object.assign(new Error(message),{status:400}); }
function value(form,key) { return String(form.get(key) ?? '').trim(); }

function notePosition(form) {
  const coordinates=['x','y'].map(key=>value(form,key));
  if(coordinates.some(raw=>!raw || !Number.isFinite(Number(raw)) || Number(raw)<0 || Number(raw)>1)) invalid('留言位置超出照片范围');
  return {x:Number(coordinates[0]),y:Number(coordinates[1])};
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
      const {people,photos} = stationAlbum(place,entry);
      const action = value(form,'action');
      const id = randomUUID();
      const token = value(form,'requestId');
      if (token && [entry.photos,entry.comments,entry.people].some(items=>items.some(item=>item.requestId===token))) return entry;
      const created = [];
      let obsolete = [];
      async function imageAsset(file,edge) {
        if (!file?.size || typeof file.arrayBuffer !== 'function') invalid('请选择图片');
        let img;
        try {
          img = await sharp(Buffer.from(await file.arrayBuffer()),{limitInputPixels:100_000_000})
            .autoOrient().resize({width:edge,height:edge,fit:'inside',withoutEnlargement:true})
            .webp({quality:88}).toBuffer({resolveWithObject:true});
        } catch {invalid('这张图片无法读取，请选择 JPG、PNG 或 WebP');}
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
      const author = value(form,'author');
      if (author && action!=='edit-comment' && !people.some(person=>person.id===author)) invalid('请重新选择本站朋友');
      try {
        if (action==='photo' || action==='legacy') {
          const file = form.get('image');
          let photoId = id;
          if (action==='legacy') {
            if (!file?.size) invalid('缺少原照片');
            photoId = 'legacy-'+createHash('sha256').update(Buffer.from(await file.arrayBuffer())).update(value(form,'oldId')).digest('hex');
            if (entry.photos.some(photo=>photo.id===photoId) || entry.hidden.includes(photoId)) return entry;
          }
          const asset = await imageAsset(file,2048);
          entry.photos.push({id:photoId,name:file.name,author,requestId:token,...asset});
        } else if (action==='person') {
          const name = value(form,'name');
          if (!name || people.some(person=>person.name===name)) invalid('请输入本站尚未使用的昵称');
          const preset = value(form,'preset');
          const file = form.get('image');
          const avatar = file?.size ? (await imageAsset(file,192)).file :
            portraits.includes(preset) ? 'avatars/'+preset+'.webp' : '';
          entry.people.push({id,name,avatar,requestId:token});
        } else if (action==='move-photo') {
          const photo=value(form,'photo'),target=value(form,'target'),side=value(form,'side');
          if(side!=='before' && side!=='after')invalid('请选择照片的放置位置');
          const order=photos.map(p=>p.id);
          if(photo===target || !order.includes(photo) || !order.includes(target))invalid('照片已变化，请重新打开相册');
          order.splice(order.indexOf(photo),1);
          order.splice(order.indexOf(target)+(side==='after'?1:0),0,photo);
          entry.photoOrder=order;
        } else if (action==='swap-photos') {
          const order=photos.map(photo=>photo.id);
          const from=order.indexOf(value(form,'photo')),to=order.indexOf(value(form,'target'));
          if(from<0 || to<0 || from===to)invalid('照片已变化，请重新打开相册');
          // A repeated drop must not swap the pair back.
          if((from<to)!==(value(form,'sourceBefore')==='true'))return entry;
          [order[from],order[to]]=[order[to],order[from]];
          entry.photoOrder=order;
        } else if (action==='remove-person') {
          const person=value(form,'person');
          const removed=entry.removedPeople ??= [];
          if(removed.includes(person))return entry;
          if(!people.some(p=>p.id===person))invalid('这位朋友不在本站名单中');
          removed.push(person);
        } else if (action==='comment') {
          const photo = value(form,'photo'), text = value(form,'text');
          if (!author || !text || !photos.some(item=>item.id===photo)) invalid('请选照片、署名并填写评论');
          const position=form.has('x') || form.has('y') ? notePosition(form) : undefined;
          entry.comments.push({id,photo,author,text,position,requestId:token});
        } else if (action==='move-comment' || action==='edit-comment') {
          const note=entry.comments.find(item=>item.id===value(form,'comment') && item.photo===value(form,'photo'));
          if(!note)invalid('这条留言已移除，请重新打开照片');
          if(action==='move-comment')note.position=notePosition(form);
          else {
            const text=value(form,'text');
            if(!text || !author)invalid('请选择署名并填写留言');
            if(author!==note.author && !people.some(person=>person.id===author))invalid('请重新选择本站朋友');
            note.text=text;note.author=author;
          }
        } else if (action==='delete-comment') {
          const photo = value(form,'photo'), commentId = value(form,'comment');
          if (!photo || !commentId) invalid('请选择要删除的评论');
          const note = entry.comments.find(item=>item.id===commentId);
          if (!note) return entry;
          if (note.photo!==photo) invalid('这条评论属于其他照片');
          entry.comments = entry.comments.filter(item=>item.id!==commentId);
        } else if (action==='delete') {
          const ids = new Set(form.getAll('photo'));
          if (!ids.size || [...ids].some(key=>!photos.some(photo=>photo.id===key))) invalid('照片已变化，请重新打开');
          obsolete = entry.photos.filter(photo=>ids.has(photo.id)).flatMap(photo=>
            [photo.file,photo.preview].filter(Boolean).map(file=>join(root,place,file.split('/').pop())));
          entry.hidden.push(...ids);
          if(entry.photoOrder)entry.photoOrder=entry.photoOrder.filter(id=>!ids.has(id));
          entry.photos = entry.photos.filter(photo=>!ids.has(photo.id));
          entry.comments = entry.comments.filter(note=>!ids.has(note.photo));
        } else invalid('未知操作');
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
