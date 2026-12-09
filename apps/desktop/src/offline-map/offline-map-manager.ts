import { app, dialog, type IpcMainInvokeEvent } from 'electron';
import { Worker } from 'node:worker_threads';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { getOfflineFileEntries, readAppSettings, updateAppSettingsSection } from '../settings/app-settings';
import { addCustomGeoNamesPoi as insertCustomGeoNamesPoi, getCustomGeoNamesPois as readCustomGeoNamesPois, getGeoNamesFeatureCode, getGeoNamesFeatureCodes, getGeoNamesPoiDatabasePath, getGeoNamesPoiSources as readGeoNamesPoiSources, prepareGeoNamesPoiDatabase, queryGeoNamesPois, removeCustomGeoNamesPoi as deleteCustomGeoNamesPoi, updateCustomGeoNamesPoi as saveCustomGeoNamesPoi, setGeoNamesPoiSourceEnabled, type CustomGeoNamesPoiInput, type GeoNamesFeatureCode, type GeoNamesPoi, type GeoNamesPoiImportProgress } from './geonames-poi-database';
import { getPocketNavigationCategories as readPocketNavigationCategories, importPocketNavigationPois, queryPocketNavigationPois, type PocketNavigationImportProgress } from './pocketnavigation-poi-database';
export interface OfflineMapStatus { obfMetadataAvailable?:boolean; obfSectionCount?:number; obfSections?:Array<{name:string;minZoom:number;maxZoom:number}>; obfIsBasemap?:boolean; obfMetadataError?:string; type?:'mbtiles'|'obf'|'mapsforge'|'garmin-img'; updateMatched?:boolean; id:string; available:boolean; enabled:boolean; filePath:string; fileName:string; fileSize:number; lastModified:number; name:string; format:string; minZoom:number; maxZoom:number; bounds:string|null; error:string|null; schema?:'shortbread'|'openmaptiles'; vectorLayers?:string[]; updateAvailable?:boolean|null; updateChecked?:boolean; updateDate?:string|null; updateSource?:string|null; }
export interface OfflineMapCatalogueFile { fileName:string; fileType:'obf'|'mbtiles'|'mapsforge'; dateMs:number|null; source:string; url:string; matched:boolean; localMapsMatched:number; updateAvailable:boolean|null; }
export interface OfflineMapUpdateCheckResult { maps:OfflineMapStatus[]; checkedAt:string; filesFound:number; matchedMaps:number; unmatchedMaps:number; catalogueFiles:OfflineMapCatalogueFile[]; sourceErrors:string[]; }
interface RemoteMapFile { fileName:string; dateMs:number|null; source:string; fileType:'obf'|'mbtiles'|'mapsforge'; url:string; }
export interface OfflineMapImportResult { maps:OfflineMapStatus[]; errors:string[]; }
export interface ResourcePackageEntry { type:'valhalla'|'osmand-resources'|'mapsforge-theme'|'poi-source'; fileName:string; path:string; sourcePath:string; fileSize:number; sourceId?:string; enabled?:boolean; poiCount?:number; }
export interface ResourcePackageScanResult { rootPath:string; geonamesTextPath:string|null; geonamesArchivePath:string|null; geonamesTextModified:number|null; geonamesArchiveModified:number|null; geonamesTextSize:number|null; geonamesArchiveSize:number|null; geonamesDatabasePath:string; geonamesDatabaseState:'ready'|'updated'|'missing-source'|'update-required'|'error'; geonamesPoiCount:number; obfFiles:string[]; mbtilesFiles:string[]; mapsforgeFiles:string[]; garminImgFiles:string[]; hillshadeFiles:string[]; valhallaConfigs:string[]; osmAndResourcesPath:string|null; mapsforgeThemeFolder:string|null; resourceEntries:ResourcePackageEntry[]; errors:string[]; }
interface OpenOfflineMap { database:DatabaseSync; tileStatement:ReturnType<DatabaseSync['prepare']>; status:OfflineMapStatus; bounds:[number,number,number,number]; area:number; }
type PoiExclusionInput = { sourceId: string; id: number; categoryId?: string; name: string; latitude: number; longitude: number };
type PoiExclusionRecord = PoiExclusionInput & { key: string };
const getPoiExclusionKey = (poi: PoiExclusionInput): string => poi.sourceId === 'pocketnavigation'
 ? ['pocketnavigation', poi.categoryId ?? '', poi.name.trim().toLocaleLowerCase(), poi.latitude.toFixed(6), poi.longitude.toFixed(6)].join('|')
 : poi.sourceId + '|' + String(poi.id);
const getPoiExclusionRecord = (poi: PoiExclusionInput): PoiExclusionRecord => ({ ...poi, key: getPoiExclusionKey(poi) });
const readPoiExclusions = (userDataPath: string): PoiExclusionRecord[] => {
 const path = join(userDataPath, 'offline-poi-exclusions.json');
 try {
  const values = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(values)) return [];
  const records: PoiExclusionRecord[] = [];
  for (const value of values) {
   if (typeof value === 'string') {
    const parts = value.split('|');
    if (parts[0] === 'geonames' && /^\d+$/.test(parts[1] ?? '')) {
     const input: PoiExclusionInput = { sourceId: 'geonames', id: Number(parts[1]), name: 'Previously hidden GeoNames POI', latitude: 0, longitude: 0 };
     records.push({ ...input, key: value });
    } else if (parts[0] === 'pocketnavigation' && parts.length >= 5) {
     const input: PoiExclusionInput = { sourceId: 'pocketnavigation', id: 0, categoryId: parts[1], name: parts[2], latitude: Number(parts[3]), longitude: Number(parts[4]) };
     records.push({ ...input, key: value });
    }
   } else if (value && typeof value === 'object') {
    const item = value as Partial<PoiExclusionInput>;
    if ((item.sourceId === 'geonames' || item.sourceId === 'pocketnavigation')
      && Number.isSafeInteger(item.id) && typeof item.name === 'string'
      && Number.isFinite(item.latitude) && Number.isFinite(item.longitude)) {
     records.push(getPoiExclusionRecord(item as PoiExclusionInput));
    }
   }
  }
  return [...new Map(records.map(record => [record.key, record])).values()];
 } catch { return []; }
};
const writePoiExclusions = (userDataPath: string, records: PoiExclusionRecord[]): void => {
 writeFileSync(join(userDataPath, 'offline-poi-exclusions.json'), JSON.stringify(records.map(({ key, ...poi }) => poi), null, 2), 'utf8');
};
const EMPTY_STATUS:OfflineMapStatus={id:'',available:false,enabled:false,filePath:'',fileName:'',fileSize:0,lastModified:0,name:'',format:'',minZoom:0,maxZoom:0,bounds:null,error:null};
export class OfflineMapManager {
 private readonly opened=new Map<string,OpenOfflineMap>();
 private readonly obfFiles=new Map<string,OfflineMapStatus>();
 private readonly mapsforgeFiles=new Map<string,OfflineMapStatus>();
 private readonly garminImgFiles=new Map<string,OfflineMapStatus>();
 private activeId:string|null=null;
 private readonly enabledByPath=new Map<string,boolean>();
 private tileDiagnosticsCount=0;
 private lastDirectory=app.getPath('documents');
 constructor(){this.restoreMaps();}
 @IpcHandler({name:'OfflineMap.chooseFile'})
 readonly chooseFile=async(_event:IpcMainInvokeEvent):Promise<OfflineMapImportResult>=>{
  const result=await dialog.showOpenDialog({title:'Add offline maps',defaultPath:this.lastDirectory,properties:['openFile','multiSelections'],filters:[{name:'All offline maps (*.mbtiles, *.obf, *.map, *.img)',extensions:['mbtiles','obf','map','img']},{name:'Garmin IMG (*.img)',extensions:['img']},{name:'Mapsforge maps (*.map)',extensions:['map']},{name:'MBTiles (*.mbtiles)',extensions:['mbtiles']},{name:'OsmAnd OBF (*.obf)',extensions:['obf']}]});
  if(result.canceled||!result.filePaths.length)return {maps:await this.getMaps(),errors:[]};
  this.lastDirectory=dirname(result.filePaths[0]);
  return this.importFilePaths(result.filePaths);
 };
 @IpcHandler({name:'OfflineMap.importFiles'})
 readonly importFiles=async(_event:IpcMainInvokeEvent,paths:string[]):Promise<OfflineMapImportResult>=>{
  if(!Array.isArray(paths))throw new Error('Offline map paths must be an array.');
  return this.importFilePaths(paths);
 };
 @IpcHandler({name:'OfflineMap.reconcileFiles'})
 readonly reconcileFiles=async(_event:IpcMainInvokeEvent,paths:string[]):Promise<OfflineMapImportResult>=>{
  if(!Array.isArray(paths))throw new Error('Offline map paths must be an array.');
  const normalizedPaths=[...new Set(paths.filter(path=>typeof path==='string'&&path.trim()).map(path=>resolve(path.trim())))];
  const wanted=new Set(normalizedPaths.map(path=>path.toLocaleLowerCase()));
  let changed=false;
  for(const [path,item] of this.opened){
   if(wanted.has(path.toLocaleLowerCase()))continue;
   try{item.database.close();}catch{}
   this.opened.delete(path);
   if(this.activeId===item.status.id)this.activeId=null;
   changed=true;
  }
  for(const path of this.obfFiles.keys())if(!wanted.has(path.toLocaleLowerCase())){this.obfFiles.delete(path);changed=true;}
  for(const path of this.mapsforgeFiles.keys())if(!wanted.has(path.toLocaleLowerCase())){this.mapsforgeFiles.delete(path);changed=true;}
  for(const path of this.garminImgFiles.keys())if(!wanted.has(path.toLocaleLowerCase())){this.garminImgFiles.delete(path);changed=true;}
  const result=await this.importFilePaths(normalizedPaths);
  if(!normalizedPaths.length&&changed)await this.persistMaps();
  return result;
 };
 @IpcHandler({name:'OfflineMap.scanResourcePackage'})
 readonly scanResourcePackage=async(event:IpcMainInvokeEvent,rootPath:string):Promise<ResourcePackageScanResult>=>{
  if(typeof rootPath!=='string'||!rootPath.trim())throw new Error('Select the extracted resource-package folder.');
  const root=resolve(rootPath.trim());
  if(!existsSync(root)||!statSync(root).isDirectory())throw new Error('Resource-package folder not found: '+root);
  const result:ResourcePackageScanResult={rootPath:root,geonamesTextPath:null,geonamesArchivePath:null,geonamesTextModified:null,geonamesArchiveModified:null,geonamesTextSize:null,geonamesArchiveSize:null,geonamesDatabasePath:getGeoNamesPoiDatabasePath(app.getPath('userData')),geonamesDatabaseState:'missing-source',geonamesPoiCount:0,obfFiles:[],mbtilesFiles:[],mapsforgeFiles:[],garminImgFiles:[],hillshadeFiles:[],valhallaConfigs:[],osmAndResourcesPath:null,mapsforgeThemeFolder:null,resourceEntries:[],errors:[]};
  const seen=new Set<string>();
  const visitedDirectories=new Set<string>();
  const directorySizes=new Map<string,number>();
  const mapsforgeThemeFolders=new Map<string,string>();
  let pocketnavigationDirectory:string|null=null;
  // Accept either the extracted OsmAnd-resources root or its rendering_styles
  // subfolder. Some resource packages do not contain default.render.xml, so
  // identify the folder by the presence of any *.render.xml style file.
  const hasRenderingStyles=(folder:string):boolean=>{
   try{return statSync(join(folder,'rendering_styles')).isDirectory();}catch{return false;}
  };
  if(basename(root).toLowerCase()==='rendering_styles')result.osmAndResourcesPath=dirname(root);
  else if(hasRenderingStyles(root))result.osmAndResourcesPath=root;
  const add=(list:string[],path:string):void=>{const key=resolve(path).toLowerCase();if(!seen.has(key)){seen.add(key);list.push(resolve(path));}};
  const walk=(directory:string,depth=0):void=>{
   if(depth>24)return;
   let canonicalDirectory:string;
   try{canonicalDirectory=realpathSync(directory);}catch(error){result.errors.push(directory+': '+(error instanceof Error?error.message:String(error)));return;}
   const canonicalKey=resolve(canonicalDirectory).toLocaleLowerCase();
   if(visitedDirectories.has(canonicalKey))return;
   visitedDirectories.add(canonicalKey);
   let entries;try{entries=readdirSync(directory,{withFileTypes:true});}catch(error){result.errors.push(directory+': '+(error instanceof Error?error.message:String(error)));return;}
   for(const entry of entries){
    const path=join(directory,entry.name);
    let isDirectory=entry.isDirectory();
    let isFile=entry.isFile();
    // Windows directory junctions and symbolic links are reparse points.
    // Dirent.isDirectory() is false for these, so follow them with stat().
    if(!isDirectory&&!isFile){
     try{
      const info=statSync(path);
      isDirectory=info.isDirectory();
      isFile=info.isFile();
     }catch{continue;}
    }
    if(isDirectory){
     const lower=entry.name.toLowerCase();
     if(lower==='theme'&&directory.toLowerCase().split(/[\\\\/]/).includes('mapsforge')){
      const key=resolve(path).toLocaleLowerCase();
      mapsforgeThemeFolders.set(key,resolve(path));
      result.mapsforgeThemeFolder??=resolve(path);
     }
     if(lower==='rendering_styles')result.osmAndResourcesPath??=directory;
     else if(hasRenderingStyles(path))result.osmAndResourcesPath??=path;
     walk(path,depth+1);
     continue;
    }
    if(!isFile)continue;
    try{
     const size=statSync(path).size;
     let parent=directory;
     while(true){
      const key=resolve(parent).toLocaleLowerCase();
      directorySizes.set(key,(directorySizes.get(key)??0)+size);
      if(key===resolve(root).toLocaleLowerCase())break;
      const next=dirname(parent);if(next===parent)break;parent=next;
     }
    }catch{/* Skip files whose size cannot be read. */}
    const ext=extname(entry.name).toLowerCase();
    const segments=path.toLowerCase().split(/[\\\\/]/);
    const lowerName=entry.name.toLowerCase();
    if(segments.includes('poi')&&segments.includes('pocketnavigation')&&['.csv','.bmp'].includes(ext))pocketnavigationDirectory=directory;
    // GeoNames files may be placed directly in POI or in a GeoNames subfolder.
    if(segments.includes('poi')){
     if(lowerName==='allcountries.txt')result.geonamesTextPath=resolve(path);
     if(lowerName==='allcountries.zip')result.geonamesArchivePath=resolve(path);
    }
    if(ext==='.mbtiles')add(result.mbtilesFiles,path);
    if(ext==='.obf'&&segments.includes('osmand')&&segments.includes('files'))add(result.obfFiles,path);
    if(ext==='.map'&&segments.includes('mapsforge'))add(result.mapsforgeFiles,path);
    if(ext==='.img'&&segments.includes('garmin'))add(result.garminImgFiles,path);
    if(['.sqlitedb','.sqlite','.db'].includes(ext)&&segments.includes('osmand')&&segments.includes('tiles'))add(result.hillshadeFiles,path);
    if(ext==='.json'&&segments.includes('openstreetmap')){
     try{const parsed=JSON.parse(readFileSync(path,'utf8')) as Record<string,unknown>;if(parsed&&typeof parsed==='object'&&'mjolnir' in parsed)add(result.valhallaConfigs,path);}catch{/* Ignore unrelated or invalid JSON files. */}
    }
   }
  };
  walk(root);
  try{if(result.geonamesTextPath){const source=statSync(result.geonamesTextPath);result.geonamesTextModified=source.mtimeMs;result.geonamesTextSize=source.size;}}catch{}
  try{if(result.geonamesArchivePath){const source=statSync(result.geonamesArchivePath);result.geonamesArchiveModified=source.mtimeMs;result.geonamesArchiveSize=source.size;}}catch{}
  try{
   const databaseStatus=await prepareGeoNamesPoiDatabase(
    result.geonamesTextPath,
    join(app.getPath('userData'),'data'),
    (progress:GeoNamesPoiImportProgress):void=>{
     try{if(!event.sender.isDestroyed())event.sender.send('OfflineMap.geoNamesImportProgress',progress);}catch{/* The renderer may close while an import is running. */}
    }
   );
   result.geonamesDatabasePath=databaseStatus.databasePath;
   result.geonamesDatabaseState=databaseStatus.state;
   result.geonamesPoiCount=databaseStatus.poiCount;
   const poiSource=readGeoNamesPoiSources(databaseStatus.databasePath).find(source=>source.sourceId==='geonames');
   if(poiSource)result.resourceEntries.push({type:'poi-source',fileName:poiSource.sourceName,path:databaseStatus.databasePath,sourcePath:result.geonamesTextPath??databaseStatus.databasePath,fileSize:statSync(databaseStatus.databasePath).size,sourceId:poiSource.sourceId,enabled:poiSource.enabled,poiCount:poiSource.poiCount});
   if(pocketnavigationDirectory){
    try{
     const imported=await importPocketNavigationPois(databaseStatus.databasePath,pocketnavigationDirectory,(progress: PocketNavigationImportProgress):void=>{
      try{if(!event.sender.isDestroyed())event.sender.send('OfflineMap.pocketNavigationImportProgress',progress);}catch{/* The renderer may close while an import is running. */}
     });
     for(const error of imported.errors)result.errors.push('Pocketnavigation: '+error);
     const pocketSource=readGeoNamesPoiSources(databaseStatus.databasePath).find(source=>source.sourceId==='pocketnavigation');
     if(pocketSource)result.resourceEntries.push({type:'poi-source',fileName:pocketSource.sourceName,path:databaseStatus.databasePath,sourcePath:pocketnavigationDirectory,fileSize:statSync(databaseStatus.databasePath).size,sourceId:pocketSource.sourceId,enabled:pocketSource.enabled,poiCount:imported.importedPois});
    }catch(error){
     result.errors.push('Pocketnavigation database: '+(error instanceof Error?error.message:String(error)));
    }
   }
  }catch(error){
   result.geonamesDatabaseState='error';
   result.errors.push('GeoNames database: '+(error instanceof Error?error.message:String(error)));
  }
  for(const key of ['obfFiles','mbtilesFiles','mapsforgeFiles','garminImgFiles','hillshadeFiles','valhallaConfigs'] as const)result[key].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));

  const directorySize=(folder:string):number=>directorySizes.get(resolve(folder).toLocaleLowerCase())??(resolve(folder).toLocaleLowerCase()===resolve(dirname(root)).toLocaleLowerCase()?directorySizes.get(resolve(root).toLocaleLowerCase())??0:0);
  const seenResourceEntries=new Set<string>();
  const addResourceEntry=(type:ResourcePackageEntry['type'],fileName:string,folder:string,sourcePath=folder):void=>{
   const key=type+'|'+resolve(folder).toLocaleLowerCase()+'|'+fileName.toLocaleLowerCase()+'|'+resolve(sourcePath).toLocaleLowerCase();
   if(seenResourceEntries.has(key))return;
   seenResourceEntries.add(key);
   result.resourceEntries.push({type,fileName,path:resolve(folder),sourcePath:resolve(sourcePath),fileSize:directorySize(folder)});
  };
  const valhallaFolders=new Map<string,{folder:string;configPath:string}>();
  for(const configPath of result.valhallaConfigs){
   const folder=dirname(configPath);
   const key=resolve(folder).toLocaleLowerCase();
   if(!valhallaFolders.has(key))valhallaFolders.set(key,{folder,configPath});
  }
  for(const {folder,configPath} of valhallaFolders.values())addResourceEntry('valhalla',basename(folder),folder,configPath);
  if(result.osmAndResourcesPath)addResourceEntry('osmand-resources','',result.osmAndResourcesPath);
  if(result.mapsforgeThemeFolder){
   const collectThemes=(directory:string,themeRoot:string,depth=0):void=>{
    if(depth>24)return;
    let entries;try{entries=readdirSync(directory,{withFileTypes:true});}catch{return;}
    for(const entry of entries){
     const path=join(directory,entry.name);
     if(entry.isDirectory())collectThemes(path,themeRoot,depth+1);
     else if(entry.isFile()&&extname(entry.name).toLowerCase()==='.xml'){
      addResourceEntry('mapsforge-theme',basename(entry.name,extname(entry.name)),themeRoot,path);
     }
    }
   };
   const themeFolders=mapsforgeThemeFolders.size>0?[...mapsforgeThemeFolders.values()]:[result.mapsforgeThemeFolder];
   for(const themeFolder of themeFolders)collectThemes(themeFolder,themeFolder);
  }
  result.resourceEntries.sort((a,b)=>a.type.localeCompare(b.type)||a.fileName.localeCompare(b.fileName,undefined,{numeric:true,sensitivity:'base'}));
  return result;
 };
 @IpcHandler({name:'OfflineMap.getGeoNamesPoiSources'})
 readonly getGeoNamesPoiSources=async():Promise<ResourcePackageEntry[]>=>{
  const userDataPath=app.getPath('userData');
  const databasePath=getGeoNamesPoiDatabasePath(userDataPath);
  await prepareGeoNamesPoiDatabase(null,userDataPath);
  const fileSize=statSync(databasePath).size;
  return readGeoNamesPoiSources(databasePath).map(source=>{
   const pocketCount=source.sourceId==='pocketnavigation'
    ?readPocketNavigationCategories(databasePath).reduce((total,category)=>total+category.poiCount,0)
    :source.poiCount;
   return {
    type:'poi-source',fileName:source.sourceName,path:databasePath,sourcePath:databasePath,
    fileSize,sourceId:source.sourceId,enabled:source.enabled,poiCount:pocketCount
   };
  });
 };
 @IpcHandler({name:'OfflineMap.getPocketNavigationCategories'})
  readonly getPocketNavigationCategories=async():Promise<Array<{categoryId:string;categoryName:string;poiCount:number}>>=>readPocketNavigationCategories(getGeoNamesPoiDatabasePath(app.getPath('userData'))).map(({categoryId,categoryName,poiCount})=>({categoryId,categoryName,poiCount}));
  @IpcHandler({name:'OfflineMap.getPocketNavigationPoiIcons'})
 readonly getPocketNavigationPoiIcons=async():Promise<Record<string,{fileName:string;dataUrl:string}>>=>{
  const databasePath=getGeoNamesPoiDatabasePath(app.getPath('userData'));
  const icons:Record<string,{fileName:string;dataUrl:string}>={};
  for(const category of readPocketNavigationCategories(databasePath)){
   if(!existsSync(category.iconPath))continue;
   const fileName=basename(category.iconPath);
   icons[category.categoryId]={fileName,dataUrl:'data:image/bmp;base64,'+readFileSync(category.iconPath).toString('base64')};
  }
  return icons;
 };
 @IpcHandler({name:'OfflineMap.getPocketNavigationPoiIconCatalog'})
 readonly getPocketNavigationPoiIconCatalog=async(_event:IpcMainInvokeEvent,offset=0,limit=120):Promise<{items:Array<{fileName:string;dataUrl:string}>;total:number}>=>{
  const databasePath=getGeoNamesPoiDatabasePath(app.getPath('userData'));
  const filePaths=[...new Map(readPocketNavigationCategories(databasePath)
   .filter(category=>existsSync(category.iconPath))
   .map(category=>[basename(category.iconPath).toLowerCase(),category.iconPath] as const)).values()]
   .sort((left,right)=>basename(left).localeCompare(basename(right)));
  const safeOffset=Math.max(0,Math.min(filePaths.length,Math.floor(Number(offset)||0)));
  const safeLimit=Math.max(1,Math.min(240,Math.floor(Number(limit)||120)));
  const items=filePaths.slice(safeOffset,safeOffset+safeLimit).map(filePath=>({
   fileName:basename(filePath),
   dataUrl:'data:image/bmp;base64,'+readFileSync(filePath).toString('base64')
  }));
  return {items,total:filePaths.length};
 };
 @IpcHandler({name:'OfflineMap.getGeoNamesFeatureCodes'})
 readonly getGeoNamesFeatureCodes=async(_event:IpcMainInvokeEvent):Promise<GeoNamesFeatureCode[]>=>{
  return getGeoNamesFeatureCodes(getGeoNamesPoiDatabasePath(app.getPath('userData')));
 };
 @IpcHandler({name:'OfflineMap.getGeoNamesFeatureCode'})
 readonly getGeoNamesFeatureCode=async(_event:IpcMainInvokeEvent,featureClass:string,featureCode:string):Promise<GeoNamesFeatureCode|null>=>{
  if(typeof featureClass!=='string'||typeof featureCode!=='string')throw new Error('A GeoNames feature class and feature code are required.');
  return getGeoNamesFeatureCode(getGeoNamesPoiDatabasePath(app.getPath('userData')),featureClass,featureCode);
 };
 @IpcHandler({name:'OfflineMap.getCustomGeoNamesPois'})
 readonly getCustomGeoNamesPois=async():Promise<GeoNamesPoi[]>=>{
  return readCustomGeoNamesPois(getGeoNamesPoiDatabasePath(app.getPath('userData')));
 };
 @IpcHandler({name:'OfflineMap.addCustomGeoNamesPoi'})
 readonly addCustomGeoNamesPoi=async(_event:IpcMainInvokeEvent,input:CustomGeoNamesPoiInput):Promise<GeoNamesPoi>=>{
  if(!input||typeof input!=='object')throw new Error('Custom POI details are required.');
  return insertCustomGeoNamesPoi(getGeoNamesPoiDatabasePath(app.getPath('userData')),input);
 };
 @IpcHandler({name:'OfflineMap.updateCustomGeoNamesPoi'})
 readonly updateCustomGeoNamesPoi=async(_event:IpcMainInvokeEvent,input:{id:number;name:string;latitude:number;longitude:number}):Promise<GeoNamesPoi>=>{
  if(!input||typeof input!=='object')throw new Error('Custom POI details are required.');
  return saveCustomGeoNamesPoi(getGeoNamesPoiDatabasePath(app.getPath('userData')),input.id,input);
 };
 @IpcHandler({name:'OfflineMap.removeCustomGeoNamesPoi'})
 readonly removeCustomGeoNamesPoi=async(_event:IpcMainInvokeEvent,id:number):Promise<void>=>{
  deleteCustomGeoNamesPoi(getGeoNamesPoiDatabasePath(app.getPath('userData')),id);
 };
 @IpcHandler({name:'OfflineMap.getGeoNamesPois'})
 readonly getGeoNamesPois=async(_event:IpcMainInvokeEvent,bounds:[number,number,number,number],limit=3000):Promise<GeoNamesPoi[]>=>{
  if(!Array.isArray(bounds)||bounds.length!==4)throw new Error('GeoNames viewport bounds must contain west, south, east and north.');
  const userDataPath=app.getPath('userData');
  const databasePath=getGeoNamesPoiDatabasePath(userDataPath);
  const excluded=new Set(readPoiExclusions(userDataPath).map(record=>record.key));
  return [
   ...queryGeoNamesPois(databasePath,bounds,limit),
   ...queryPocketNavigationPois(databasePath,bounds,Math.max(1,limit))
  ].filter(poi=>!excluded.has(getPoiExclusionKey({
   sourceId:poi.sourceId,id:poi.id,categoryId:'categoryId' in poi && typeof poi.categoryId === 'string' ? poi.categoryId : undefined,name:poi.name,
   latitude:poi.latitude,longitude:poi.longitude
  })));
 };
 @IpcHandler({name:'OfflineMap.excludePoi'})
 readonly excludePoi=async(_event:IpcMainInvokeEvent,input:PoiExclusionInput):Promise<void>=>{
  if(!input||!['geonames','pocketnavigation'].includes(input.sourceId)
   ||!Number.isSafeInteger(input.id)||typeof input.name!=='string'||!input.name.trim()
   ||!Number.isFinite(input.latitude)||!Number.isFinite(input.longitude)
   ||(input.sourceId==='pocketnavigation'&&typeof input.categoryId!=='string')) {
   throw new Error('A valid imported POI is required for exclusion.');
  }
  const userDataPath=app.getPath('userData');
  const records=readPoiExclusions(userDataPath);
  const next=getPoiExclusionRecord(input);
  writePoiExclusions(userDataPath,[...records.filter(record=>record.key!==next.key),next]);
 };
 @IpcHandler({name:'OfflineMap.getExcludedPois'})
 readonly getExcludedPois=async():Promise<PoiExclusionRecord[]>=>{
  return readPoiExclusions(app.getPath('userData'));
 };
 @IpcHandler({name:'OfflineMap.removeExcludedPoi'})
 readonly removeExcludedPoi=async(_event:IpcMainInvokeEvent,input:PoiExclusionInput):Promise<void>=>{
  if(!input||!['geonames','pocketnavigation'].includes(input.sourceId)||!Number.isSafeInteger(input.id)
   ||typeof input.name!=='string'||!Number.isFinite(input.latitude)||!Number.isFinite(input.longitude)) {
   throw new Error('A valid excluded POI is required.');
  }
  const userDataPath=app.getPath('userData');
  const key=getPoiExclusionKey(input);
  writePoiExclusions(userDataPath,readPoiExclusions(userDataPath).filter(record=>record.key!==key));
 };
 @IpcHandler({name:'OfflineMap.exportExcludedPois'})
 readonly exportExcludedPois=async():Promise<{success:boolean;count:number}>=>{
  const records=readPoiExclusions(app.getPath('userData'));
  const result=await dialog.showSaveDialog({title:'Export excluded POIs',defaultPath:'LumaScope-excluded-pois.json',filters:[{name:'LumaScope POI exclusions',extensions:['json']}]});
  if(result.canceled||!result.filePath)return {success:false,count:0};
  writeFileSync(result.filePath,JSON.stringify({format:'lumascope-poi-exclusions',version:1,pois:records.map(({key,...poi})=>poi)},null,2),'utf8');
  return {success:true,count:records.length};
 };
 @IpcHandler({name:'OfflineMap.importExcludedPois'})
 readonly importExcludedPois=async():Promise<{success:boolean;imported:number;total:number}>=>{
  const result=await dialog.showOpenDialog({title:'Import excluded POIs',properties:['openFile'],filters:[{name:'LumaScope POI exclusions (*.json)',extensions:['json']}]});
  if(result.canceled||!result.filePaths.length)return {success:false,imported:0,total:0};
  const parsed=JSON.parse(readFileSync(result.filePaths[0],'utf8')) as {format?:unknown;version?:unknown;pois?:unknown};
  if(parsed?.format!=='lumascope-poi-exclusions'||!Array.isArray(parsed.pois))throw new Error('The selected file is not a valid LumaScope POI exclusion export.');
  const imported:PoiExclusionRecord[]=[];
  for(const item of parsed.pois){
   if(!item||typeof item!=='object')continue;
   const poi=item as PoiExclusionInput;
   if((poi.sourceId==='geonames'||poi.sourceId==='pocketnavigation')&&Number.isSafeInteger(poi.id)
    &&typeof poi.name==='string'&&Number.isFinite(poi.latitude)&&Number.isFinite(poi.longitude)
    &&(poi.sourceId!=='pocketnavigation'||typeof poi.categoryId==='string')) imported.push(getPoiExclusionRecord(poi));
  }
  if(imported.length!==parsed.pois.length)throw new Error('The export contains invalid POI entries; no entries were imported.');
  const merged=new Map(readPoiExclusions(app.getPath('userData')).map(record=>[record.key,record]));
  for(const record of imported)merged.set(record.key,record);
  writePoiExclusions(app.getPath('userData'),[...merged.values()]);
  return {success:true,imported:imported.length,total:merged.size};
 };
 @IpcHandler({name:'OfflineMap.removeImportablePoiData'})
 readonly removeImportablePoiData=async():Promise<void>=>{
  const workerPath=join(__dirname,'poi-database-removal-worker.js');
  const databasePath=getGeoNamesPoiDatabasePath(app.getPath('userData'));
  await new Promise<void>((resolveWorker,rejectWorker)=>{
   const worker=new Worker(workerPath,{
    workerData:{databasePath},
    execArgv:workerPath.endsWith('.ts')?['--require','ts-node/register']:undefined
   });
   let settled=false;
   const finish=(error?:Error):void=>{
    if(settled)return;
    settled=true;
    if(error)rejectWorker(error);else resolveWorker();
   };
   worker.once('message',(response:{success:boolean;error?:string})=>{
    if(response?.success)finish();
    else finish(new Error(response?.error||'POI removal worker failed.'));
   });
   worker.once('error',error=>finish(error));
   worker.once('exit',code=>{
    if(code!==0)finish(new Error('POI removal worker exited unexpectedly (code '+code+').'));
    else if(!settled)finish(new Error('POI removal worker exited without a result.'));
   });
  });
  // Drop category-to-BMP overrides as well: the imported category records and
  // their source paths have just been removed from the POI database.
  await updateAppSettingsSection('mapWindow', { pocketNavigationPoiCategoryIcons: {} });
 };
 @IpcHandler({name:'OfflineMap.setGeoNamesPoiSourceEnabled'})
 readonly setGeoNamesPoiSourceEnabled=async(_event:IpcMainInvokeEvent,sourceId:string,enabled:boolean):Promise<void>=>{
  if(typeof sourceId!=='string'||!sourceId.trim()||typeof enabled!=='boolean')throw new Error('A POI source ID and boolean Active state are required.');
  setGeoNamesPoiSourceEnabled(getGeoNamesPoiDatabasePath(app.getPath('userData')),sourceId,enabled);
 };
 @IpcHandler({name:'OfflineMap.checkFiles'})
 readonly checkFiles=async(_event?:IpcMainInvokeEvent):Promise<OfflineMapStatus[]>=>{
  const refresh=(status:OfflineMapStatus):OfflineMapStatus=>{
   try{
    const stats=statSync(status.filePath);
    if(!stats.isFile()||stats.size<=0)throw new Error('Not a valid non-empty file');
    return {...status,available:true,fileSize:stats.size,lastModified:stats.mtimeMs,error:null};
   }catch{
    return {...status,available:false,error:'File not found'};
   }
  };
  for(const item of this.opened.values())item.status=refresh(item.status);
  for(const [path,status] of this.obfFiles)this.obfFiles.set(path,refresh(status));
  for(const [path,status] of this.mapsforgeFiles)this.mapsforgeFiles.set(path,refresh(status));
  for(const [path,status] of this.garminImgFiles)this.garminImgFiles.set(path,refresh(status));
  return this.getMaps();
 };
 @IpcHandler({name:'OfflineMap.getMaps'})
 readonly getMaps=async(_event?:IpcMainInvokeEvent):Promise<OfflineMapStatus[]>=>{
  const all=[...this.opened.values()].map(item=>({...item.status})).concat([...this.obfFiles.values()].map(item=>({...item})),[...this.mapsforgeFiles.values()].map(item=>({...item})),[...this.garminImgFiles.values()].map(item=>({...item})));
  // Resource-package discovery and restored settings can refer to the same Windows path
  // with different casing or separator forms. Return one row per physical file.
  const unique=new Map<string,OfflineMapStatus>();
  for(const map of all){
   const pathKey=resolve(map.filePath||map.id).replace(/[\\/]+$/,'').toLocaleLowerCase();
   if(!unique.has(pathKey))unique.set(pathKey,map);
  }
  return [...unique.values()];
 };
 @IpcHandler({name:'OfflineMap.checkForUpdates'})
 readonly checkForUpdates=async(_event?:IpcMainInvokeEvent):Promise<OfflineMapUpdateCheckResult>=>{
  const offlineSettings=(readAppSettings().offline??{}) as Record<string,unknown>;
  const savedSources=Array.isArray(offlineSettings.updateSources)?offlineSettings.updateSources:[];
  const sources=savedSources.filter((entry):entry is {url:string;fileType:'obf'|'mbtiles'|'mapsforge';useForUpdates:boolean}=>{
   if(!entry||typeof entry!=='object')return false;
   const source=entry as Record<string,unknown>;
   return typeof source.url==='string'&&(source.fileType==='obf'||source.fileType==='mbtiles'||source.fileType==='mapsforge')&&source.useForUpdates===true;
  }).map(source=>({name:(()=>{try{return new URL(source.url).hostname;}catch{return source.url;}})(),url:source.url,fileType:source.fileType}));
  const files:RemoteMapFile[]=[];const sourceErrors:string[]=[];
  const fetchPage=async(url:string):Promise<string>=>{
   const response=await fetch(url,{headers:{'User-Agent':'LumaScope offline map update checker'},signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw new Error('HTTP '+response.status+' '+response.statusText);
   return response.text();
  };
  const parseDate=(text:string,fileName:string):number|null=>{
   let match=text.match(/\b(20\d{2})[-\\/](\d{2})[-\\/](\d{2})(?:[ T](\d{2}):(\d{2}))?/);
   if(match)return Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3]),Number(match[4]??0),Number(match[5]??0));
   match=text.match(/\b(\d{2})\.(\d{2})\.(20\d{2})(?:[ ,]+(\d{2}):(\d{2}))?/);
   if(match)return Date.UTC(Number(match[3]),Number(match[2])-1,Number(match[1]),Number(match[4]??0),Number(match[5]??0));
   match=text.match(/\b(20\d{2})\/(\d{2})\b/);
   if(match)return Date.UTC(Number(match[1]),Number(match[2])-1,1);
   match=fileName.match(/(?:^|[-_])(20\d{2})[-_](\d{2})[-_](\d{2})(?:[-_.]|$)/);
   if(match)return Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3]));
   return null;
  };
  const parseFiles=(html:string,baseUrl:string,source:string,fileType:'obf'|'mbtiles'|'mapsforge'):void=>{
   const anchors=html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);
   for(const anchor of anchors){
    const href=anchor[1].replace(/&amp;/g,'&');const label=anchor[2].replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
    let fileName=label;
    try{fileName=decodeURIComponent(new URL(href,baseUrl).pathname.split('/').pop()||label);}catch{}
    const extensionPattern=fileType==='obf'?/\.obf(?:\.zip)?$/i:fileType==='mapsforge'?/\.map(?:\.zip)?$/i:/\.mbtiles$/i;
    if(!extensionPattern.test(fileName)&&!extensionPattern.test(label))continue;
    if(!extensionPattern.test(fileName))fileName=label;
    const position=anchor.index??0;const rowStart=Math.max(html.lastIndexOf('<tr',position),html.lastIndexOf('<li',position));
    let rowEnd=html.indexOf('</tr>',position);const liEnd=html.indexOf('</li>',position);
    if(rowEnd<0||(liEnd>=0&&liEnd<rowEnd))rowEnd=liEnd;
    const context=html.slice(rowStart>=0?rowStart:Math.max(0,position-350),rowEnd>=0?rowEnd+5:Math.min(html.length,position+500));
    files.push({fileName,dateMs:parseDate(context,fileName),source,fileType,url:new URL(href,baseUrl).toString()});
   }
  };
  const crawlMapsforgeDirectory=async(sourceUrl:string,sourceName:string):Promise<void>=>{
   const root=new URL(sourceUrl);const rootPath=root.pathname.endsWith('/')?root.pathname:root.pathname+'/';
   const pending:Array<{url:string;depth:number}>=[{url:sourceUrl,depth:0}];const visited=new Set<string>();
   while(pending.length){
    const current=pending.shift()!;if(visited.has(current.url))continue;visited.add(current.url);
    const html=await fetchPage(current.url);parseFiles(html,current.url,sourceName,'mapsforge');
    if(current.depth>=4)continue;
    const anchors=html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi);
    for(const anchor of anchors){
     const href=anchor[1].replace(/&amp;/g,'&');if(!href.endsWith('/')||href==='../'||href==='./')continue;
     try{
      const child=new URL(href,current.url);
      if(child.origin!==root.origin||!child.pathname.startsWith(rootPath)||visited.has(child.toString()))continue;
      pending.push({url:child.toString(),depth:current.depth+1});
     }catch{}
    }
   }
  };
  const tasks=sources.map(async source=>{
   try{
    if(source.fileType==='mapsforge'){
     await crawlMapsforgeDirectory(source.url,source.name);
     return;
    }
    const html=await fetchPage(source.url);parseFiles(html,source.url,source.name,source.fileType);
    if(source.url.includes('geofabrik.de')){
     const rawIndex=html.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*(?:raw directory index|directory index)\s*<\/a>/i);
     if(rawIndex){
      const indexUrl=new URL(rawIndex[1].replace(/&amp;/g,'&'),source.url).toString();
      const indexHtml=await fetchPage(indexUrl);parseFiles(indexHtml,indexUrl,source.name,source.fileType);
     }
    }
   }catch(error){sourceErrors.push(source.name+': '+(error instanceof Error?error.message:String(error)));}
  });
  await Promise.all(tasks);
  const normalize=(name:string):string=>name.split(/[\\/]/).pop()!.toLowerCase().replace(/\.zip$/i,'').replace(/_2(?=\.obf$)/i,'').normalize('NFKC').replace(/\s+/g,' ').trim();
  const maps=[...this.opened.values()].map(value=>value.status).concat([...this.obfFiles.values()],[...this.mapsforgeFiles.values()]);
  let matchedMaps=0;
  for(const item of maps){
   const key=normalize(item.fileName);
   // A catalogue entry is a match by filename and file type. A missing date
   // must not turn an existing download into an unmatched map.
   const matches=files.filter(file=>file.fileType===(item.type??'mbtiles')&&normalize(file.fileName)===key).sort((a,b)=>(b.dateMs??0)-(a.dateMs??0));
   const latest=matches[0];
   item.updateChecked=true;
   item.updateMatched=!!latest;
   if(latest)matchedMaps++;
   item.updateAvailable=latest?.dateMs!==null&&latest?.dateMs!==undefined?latest.dateMs>item.lastModified:null;
   item.updateDate=latest?.dateMs!==null&&latest?.dateMs!==undefined?new Date(latest.dateMs).toISOString():null;
   item.updateSource=latest?.source??null;
  }
  const catalogueFiles=files.map(file=>{
   const localMatches=maps.filter(item=>file.fileType===(item.type??'mbtiles')&&normalize(file.fileName)===normalize(item.fileName));
   const updateAvailable=localMatches.some(item=>item.updateAvailable===true)?true:localMatches.length>0&&localMatches.every(item=>item.updateAvailable===false)?false:null;
   return {...file,matched:localMatches.length>0,localMapsMatched:localMatches.length,updateAvailable};
  }).sort((a,b)=>a.fileName.localeCompare(b.fileName));
  return {maps:await this.getMaps(),checkedAt:new Date().toISOString(),filesFound:files.length,matchedMaps,unmatchedMaps:maps.length-matchedMaps,catalogueFiles,sourceErrors};
 };
 @IpcHandler({name:'OfflineMap.setEnabled'})
 readonly setEnabled=async(_event:IpcMainInvokeEvent,id:string,enabled:boolean):Promise<OfflineMapStatus[]>=>{
  return this.setEnabledBatchInternal([{id,enabled}]);
 };
 @IpcHandler({name:'OfflineMap.setEnabledBatch'})
 readonly setEnabledBatch=async(
  _event:IpcMainInvokeEvent,
  updates:Array<{id:string;enabled:boolean}>
 ):Promise<OfflineMapStatus[]>=>{
  if(!Array.isArray(updates))throw new Error('Map updates must be an array.');
  for(const update of updates){
   if(!update||typeof update.id!=='string'||typeof update.enabled!=='boolean')throw new Error('Each map update must contain an ID and boolean enabled state.');
  }
  return this.setEnabledBatchInternal(updates);
 };
 private async setEnabledBatchInternal(
  updates:Array<{id:string;enabled:boolean}>
 ):Promise<OfflineMapStatus[]>{
  for(const {id,enabled} of updates){
   const item=this.opened.get(id);const obf=this.obfFiles.get(id);const mapsforge=this.mapsforgeFiles.get(id);const garmin=this.garminImgFiles.get(id);
   if(mapsforge){mapsforge.enabled=enabled;this.enabledByPath.set(id,enabled);}
   if(garmin){garmin.enabled=enabled;this.enabledByPath.set(id,enabled);}
   if(obf){obf.enabled=enabled;this.enabledByPath.set(id,enabled);}
   if(item){item.status.enabled=enabled;this.enabledByPath.set(id,enabled);if(!enabled&&this.activeId===id)this.activeId=null;}
  }
  await this.persistMaps();
  return this.getMaps();
 }
 @IpcHandler({name:'OfflineMap.setAllEnabled'})
 readonly setAllEnabled=async(_event:IpcMainInvokeEvent,enabled:boolean):Promise<OfflineMapStatus[]>=>{
  if(typeof enabled!=='boolean')throw new Error('The Active state must be a boolean.');
  for(const [id,item] of this.opened){item.status.enabled=enabled;this.enabledByPath.set(id,enabled);}
  for(const [id,item] of this.obfFiles){item.enabled=enabled;this.enabledByPath.set(id,enabled);}
  for(const [id,item] of this.mapsforgeFiles){item.enabled=enabled;this.enabledByPath.set(id,enabled);}
  for(const [id,item] of this.garminImgFiles){item.enabled=enabled;this.enabledByPath.set(id,enabled);}
  if(!enabled)this.activeId=null;
  await this.persistMaps();
  return this.getMaps();
 };
 @IpcHandler({name:'OfflineMap.removeFile'})
 readonly removeFile=async(_event:IpcMainInvokeEvent,id:string):Promise<OfflineMapStatus[]>=>{
  const obf=this.obfFiles.get(id);if(obf)this.obfFiles.delete(id);const mapsforge=this.mapsforgeFiles.get(id);if(mapsforge)this.mapsforgeFiles.delete(id);const garmin=this.garminImgFiles.get(id);if(garmin)this.garminImgFiles.delete(id); const item=this.opened.get(id); if(item){item.database.close();this.opened.delete(id);if(this.activeId===id)this.activeId=null;} if(obf||mapsforge||garmin||item)await this.persistMaps(); return this.getMaps();
 };
 @IpcHandler({name:'OfflineMap.getStatus'})
 readonly getStatus=async(_event?:IpcMainInvokeEvent):Promise<OfflineMapStatus>=>{const item=this.activeId?this.opened.get(this.activeId):null;return item?{...item.status}:{...EMPTY_STATUS};};
 @IpcHandler({name:'OfflineMap.selectForCoordinates'})
 readonly selectForCoordinates=async(_event:IpcMainInvokeEvent,latitude:number,longitude:number):Promise<OfflineMapStatus|null>=>{
  if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)return null;
  const matches=[...this.opened.values()].filter(item=>item.status.enabled&&longitude>=item.bounds[0]&&longitude<=item.bounds[2]&&latitude>=item.bounds[1]&&latitude<=item.bounds[3]).sort((a,b)=>a.area-b.area);
  const selected=matches[0]??null;this.activeId=selected?.status.id??null;return selected?{...selected.status}:null;
 };
 getTile(z:number,x:number,xyzY:number,mapId?:string|null):Uint8Array|null{
  const opened=mapId?this.opened.get(mapId):(this.activeId?this.opened.get(this.activeId):null);
  if(!opened||z<opened.status.minZoom||z>opened.status.maxZoom)return null;
  const dimension=2**z;if(x<0||x>=dimension||xyzY<0||xyzY>=dimension)return null;
  const tmsY=dimension-1-xyzY;const row=opened.tileStatement.get(z,x,tmsY) as {tile_data?:Uint8Array}|undefined;
  const tile=row?.tile_data?Buffer.from(row.tile_data):null;
  if(this.tileDiagnosticsCount<12){console.info(`[OfflineMap] tile ${opened.status.name} z${z}/${x}/${xyzY} tmsY=${tmsY} ${tile?'found':'missing'} bytes=${tile?.byteLength??0}`);this.tileDiagnosticsCount++;}
  return tile;
 }
 private restoreMaps():void{
  try{
   const storedSettings=readAppSettings();
   let sourceSettings=storedSettings;
   let offlineSettings={
    ...(storedSettings.Maps && typeof storedSettings.Maps==='object' ? storedSettings.Maps as Record<string,unknown> : {}),
    ...(storedSettings.offlineMaps && typeof storedSettings.offlineMaps==='object' ? storedSettings.offlineMaps as Record<string,unknown> : {}),
    ...(storedSettings.offline && typeof storedSettings.offline==='object' ? storedSettings.offline as Record<string,unknown> : {})
   };
   if(!Array.isArray(offlineSettings.paths)&&!Array.isArray(offlineSettings.filePaths)){
    const legacyPath=join(app.getPath('userData'),'offline-map.json');
    if(existsSync(legacyPath)){
     offlineSettings={...offlineSettings,...JSON.parse(readFileSync(legacyPath,'utf8')) as Record<string,unknown>};
     sourceSettings={...storedSettings,offline:offlineSettings};
    }
   }
   if(typeof offlineSettings.lastDirectory==='string'&&existsSync(offlineSettings.lastDirectory))this.lastDirectory=offlineSettings.lastDirectory;
   const configuredEntries=getOfflineFileEntries(sourceSettings);
   const mapEntries=configuredEntries.filter(entry=>['mbtiles','obf','mapsforge-map','garmin-img'].includes(entry.type));
   const retainedEntries:typeof configuredEntries=[];
   let removedMissingPaths=false;
   for(const entry of mapEntries){
    const path=entry.path;
    if(!existsSync(path)){removedMissingPaths=true;continue;}
    this.enabledByPath.set(path,entry.enabled);
    try{
     if(entry.type==='obf'||extname(path).toLowerCase()==='.obf')this.openObfFile(path);
     else if(entry.type==='mbtiles'||extname(path).toLowerCase()==='.mbtiles')this.openFile(path);
     else if(entry.type==='mapsforge-map'||extname(path).toLowerCase()==='.map')this.openMapsforgeFile(path);
     else if(entry.type==='garmin-img'||extname(path).toLowerCase()==='.img')this.openGarminImgFile(path);
     retainedEntries.push(entry);
    }catch(error){console.warn('[OfflineMap] Could not restore offline map:',path,error);}
   }
   const allEntries=configuredEntries.filter(entry=>!['mbtiles','obf','mapsforge-map','garmin-img'].includes(entry.type)).concat(retainedEntries);
   const hasTypedEntries=Array.isArray(offlineSettings.paths)
    && offlineSettings.paths.every((entry:unknown)=>!!entry&&typeof entry==='object'
      && typeof (entry as {path?:unknown}).path==='string'
      && typeof (entry as {enabled?:unknown}).enabled==='boolean'
      && typeof (entry as {type?:unknown}).type==='string'
      && typeof (entry as {size?:unknown}).size==='number');
   if(!hasTypedEntries||removedMissingPaths||sourceSettings!==storedSettings){
    void updateAppSettingsSection('offline',{paths:allEntries,lastDirectory:this.lastDirectory})
     .catch(error=>console.error('[OfflineMap] Could not migrate or update offline file settings:',error));
   }
  }catch(error){console.error('[OfflineMap] Could not restore map list:',error);}
 }
 private async importFilePaths(paths:string[]):Promise<OfflineMapImportResult>{
  const errors:string[]=[];
  const uniquePaths=[...new Set(paths.filter(path=>typeof path==='string'&&path.trim()).map(path=>path.trim()))];
  for(const filePath of uniquePaths){
   try{const ext=extname(filePath).toLowerCase();if(ext==='.obf')this.openObfFile(filePath);else if(ext==='.map')this.openMapsforgeFile(filePath);else if(ext==='.mbtiles')this.openFile(filePath);else if(ext==='.img')this.openGarminImgFile(filePath);else errors.push(filePath+': unsupported offline map file type');}
   catch(error){errors.push(filePath+': '+(error instanceof Error?error.message:String(error)));}
  }
  if(uniquePaths.length){this.lastDirectory=dirname(resolve(uniquePaths[0]));await this.persistMaps();}
  if(errors.length)console.error('[OfflineMap] Some offline maps could not be added:',errors);
  return {maps:await this.getMaps(),errors};
 }
 private persistMaps():Promise<void>{
  const entries=new Map<string,{path:string;enabled:boolean;type:'mbtiles'|'obf'|'mapsforge-map'|'garmin-img';size:number}>();
  const add=(path:string,enabled:boolean,type:'mbtiles'|'obf'|'mapsforge-map'|'garmin-img',size:number):void=>{
   const key=resolve(path).toLocaleLowerCase();
   if(!entries.has(key))entries.set(key,{path,enabled,type,size});
  };
  for(const [path,item] of this.opened)add(path,item.status.enabled,'mbtiles',item.status.fileSize);
  for(const [path,item] of this.obfFiles)add(path,item.enabled,'obf',item.fileSize);
  for(const [path,item] of this.mapsforgeFiles)add(path,item.enabled,'mapsforge-map',item.fileSize);
  for(const [path,item] of this.garminImgFiles)add(path,item.enabled,'garmin-img',item.fileSize);
  const paths=[...entries.values()];
  return updateAppSettingsSection('offline',{paths,lastDirectory:this.lastDirectory}).catch(error=>{console.error('[OfflineMap] Could not save map settings:',error);throw error;});
 }
 private openMapsforgeFile(filePath:string):void{
  const absolutePath=resolve(filePath);
  if(extname(absolutePath).toLowerCase()!=='.map')throw new Error('The selected file must have the .map extension.');
  if(!existsSync(absolutePath))throw new Error('The selected Mapsforge map file does not exist.');
  if(this.mapsforgeFiles.has(absolutePath))return;
  const fileStats=statSync(absolutePath);
  if(!fileStats.isFile()||fileStats.size<=0)throw new Error('The selected Mapsforge map file is empty or invalid.');
  const fileName=basename(absolutePath);
  this.mapsforgeFiles.set(absolutePath,{type:'mapsforge',id:absolutePath,available:true,enabled:this.enabledByPath.get(absolutePath)??true,filePath:absolutePath,fileName,fileSize:fileStats.size,lastModified:fileStats.mtimeMs,name:fileName.replace(/\\.map$/i,''),format:'Mapsforge',minZoom:0,maxZoom:22,bounds:null,error:null});
 }
 private openGarminImgFile(filePath:string):void{
  const absolutePath=resolve(filePath);
  if(extname(absolutePath).toLowerCase()!=='.img')throw new Error('The selected Garmin map file must have the .img extension.');
  if(!existsSync(absolutePath))throw new Error('The selected Garmin IMG file does not exist.');
  const normalizedPath=absolutePath.toLocaleLowerCase();
  if([...this.garminImgFiles.keys()].some(path=>path.toLocaleLowerCase()===normalizedPath))return;
  const fileStats=statSync(absolutePath);
  if(!fileStats.isFile()||fileStats.size<=0)throw new Error('The selected Garmin IMG file is empty or invalid.');
  const fileName=basename(absolutePath);
  this.garminImgFiles.set(absolutePath,{type:'garmin-img',id:absolutePath,available:true,enabled:this.enabledByPath.get(absolutePath)??true,filePath:absolutePath,fileName,fileSize:fileStats.size,lastModified:fileStats.mtimeMs,name:fileName.slice(0,-4),format:'Garmin IMG',minZoom:0,maxZoom:0,bounds:null,error:null});
 }
 private openObfFile(filePath:string):void{
  const absolutePath=resolve(filePath);if(extname(absolutePath).toLowerCase()!=='.obf')throw new Error('The selected file must have the .obf extension.');
  if(!existsSync(absolutePath))throw new Error('The selected OBF file does not exist.');if(this.obfFiles.has(absolutePath))return;
  const fileStats=statSync(absolutePath);if(!fileStats.isFile()||fileStats.size<=0)throw new Error('The selected OBF file is empty or invalid.');
  const fileName=basename(absolutePath);const status:OfflineMapStatus={type:'obf',id:absolutePath,available:true,enabled:this.enabledByPath.get(absolutePath)??true,filePath:absolutePath,fileName,fileSize:fileStats.size,lastModified:fileStats.mtimeMs,name:fileName.replace(/\\.obf$/i,''),format:'OBF',minZoom:0,maxZoom:0,bounds:null,error:null};
  this.obfFiles.set(absolutePath,status);
 }
 private openFile(filePath:string):void{
  const absolutePath=resolve(filePath);if(extname(absolutePath).toLowerCase()!=='.mbtiles')throw new Error('The selected file must have the .mbtiles extension.');
  if(!existsSync(absolutePath))throw new Error('The selected MBTiles file does not exist.');if(this.opened.has(absolutePath))return;
  const database=new DatabaseSync(absolutePath,{readOnly:true});
  try{
   database.exec('PRAGMA query_only = ON;');
   const hasMetadata=database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type IN ('table','view') AND name='metadata'").get();
   const hasTiles=database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type IN ('table','view') AND name='tiles'").get();
   if(!hasMetadata||!hasTiles)throw new Error('The SQLite file is not a valid MBTiles database (metadata or tiles table missing).');
   const rows=database.prepare('SELECT name,value FROM metadata').all() as Array<{name:string;value:string}>;const metadata=new Map(rows.map(item=>[item.name,item.value]));
   const format=metadata.get('format')?.toLowerCase()??'';if(format!=='pbf')throw new Error('Unsupported MBTiles format "'+(format||'missing')+'". Expected vector tiles (pbf).');
   const minZoom=Number(metadata.get('minzoom')),maxZoom=Number(metadata.get('maxzoom'));
   if(!Number.isInteger(minZoom)||!Number.isInteger(maxZoom)||minZoom<0||maxZoom>22||minZoom>maxZoom)throw new Error('The MBTiles zoom metadata is missing or invalid.');
   let layers:unknown;try{layers=(JSON.parse(metadata.get('json')??'{}') as {vector_layers?:unknown}).vector_layers;}catch{throw new Error('The MBTiles vector-layer metadata contains invalid JSON.');}
   if(!Array.isArray(layers)||!layers.length)throw new Error('The MBTiles file does not contain valid vector_layers metadata.');
   const vectorLayers=(layers as Array<{id?:unknown}>).map(layer=>typeof layer.id==='string'?layer.id:'').filter(Boolean);
   const layerIds=new Set(vectorLayers);
   const isShortbread=['land','streets','water_polygons'].every(id=>layerIds.has(id));
   const isOpenMapTiles=layerIds.has('transportation')&&layerIds.has('water')&&(layerIds.has('landcover')||layerIds.has('landuse'));
   if(!isShortbread&&!isOpenMapTiles)throw new Error('Unsupported MBTiles vector schema. Expected Shortbread (land, streets, water_polygons) or OpenMapTiles (transportation, water, landcover/landuse). Available layers: '+vectorLayers.join(', ')+'.');
   const schema:'shortbread'|'openmaptiles'=isShortbread?'shortbread':'openmaptiles';
   const raw=(metadata.get('bounds')??'').split(',').map(Number);
   const bounds=raw.length===4&&raw.every(Number.isFinite)&&raw[0]>=-180&&raw[2]<=180&&raw[1]>=-90&&raw[3]<=90&&raw[0]<raw[2]&&raw[1]<raw[3]?raw as [number,number,number,number]:null;
   if(!bounds)throw new Error('The MBTiles file has missing or invalid geographic bounds metadata.');
   const tileStatement=database.prepare('SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?');
   const sample=database.prepare('SELECT tile_data FROM tiles LIMIT 1').get() as {tile_data?:Uint8Array}|undefined;
   if(!sample?.tile_data||Buffer.from(sample.tile_data).subarray(0,2).toString('hex')!=='1f8b')throw new Error('The MBTiles tiles are not gzip-compressed PBF data.');
   const fileStats=statSync(absolutePath);
   const status:OfflineMapStatus={type:'mbtiles',id:absolutePath,available:true,enabled:this.enabledByPath.get(absolutePath)??true,filePath:absolutePath,fileName:basename(absolutePath),fileSize:fileStats.size,lastModified:fileStats.mtimeMs,name:metadata.get('name')??absolutePath.split(/[\\/]/).pop()??'Offline map',format,minZoom,maxZoom,bounds:bounds.join(','),error:null,schema,vectorLayers};
   this.opened.set(absolutePath,{database,tileStatement,status,bounds,area:(bounds[2]-bounds[0])*(bounds[3]-bounds[1])});if(!this.activeId&&status.enabled)this.activeId=absolutePath;
  }catch(error){database.close();throw error;}
 }
}
