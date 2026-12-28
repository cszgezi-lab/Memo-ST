import {isMissingProductEntry} from './product-host-adapters.js';

export async function readOptionalEntry(store,address){
  if(typeof store.tryGetJson==='function')return store.tryGetJson(address);
  // TT's throwing getJson displays a native error before rejecting a missing
  // key. Match the existing product-store contract: list this namespace first,
  // and never classify a listed but unreadable entry as an empty original.
  if(typeof store.listKeys==='function'){
    const keys=await store.listKeys({namespace:address.namespace,...(address.table===undefined?{}:{table:address.table})});
    if(!Array.isArray(keys)||keys.some(k=>typeof k!=='string'))throw new TypeError('存储目录无效');
    if(!keys.includes(address.key))return {found:false};
    return {found:true,value:await store.getJson(address)};
  }
  try{const value=await store.getJson(address);return value===undefined?{found:false}:{found:true,value};}
  catch(error){if(isMissingProductEntry(error))return {found:false};throw error;}
}
