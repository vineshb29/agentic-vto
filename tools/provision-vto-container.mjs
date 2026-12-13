import assert from 'node:assert/strict';
import { CosmosClient } from '@azure/cosmos';
import { loadAppConfig } from '../server/config.mjs';
const config=loadAppConfig();
const id=config.AZURE_COSMOS_VTO_CONTAINER||'AgenticVTO';
const sources=['taxapp','Articles','CharlesWeeklySignals',config.AZURE_COSMOS_CONTAINER_QUEUE_ITEMS,config.AZURE_COSMOS_REGULATION_CONTAINER,config.AZURE_COSMOS_CHARLES_WEEKLY_SIGNAL_CONTAINER].filter(Boolean).map(name=>name.toLowerCase());
assert.ok(!sources.includes(id.toLowerCase()),'VTO storage must never target a source container');
assert.ok(config.AZURE_COSMOS_ENDPOINT&&config.AZURE_COSMOS_KEY&&config.AZURE_COSMOS_DATABASE_NAME,'Cosmos configuration missing');
const client=new CosmosClient({endpoint:config.AZURE_COSMOS_ENDPOINT,key:config.AZURE_COSMOS_KEY});
const database=client.database(config.AZURE_COSMOS_DATABASE_NAME);
let resource,created=false;
try{resource=(await database.container(id).read()).resource;}
catch(error){if(error.code!==404)throw new Error('The dedicated VTO container could not be inspected.');}
if(!resource){const result=await database.containers.create({id,partitionKey:{paths:['/workspaceId'],kind:'Hash'},defaultTtl:-1});resource=result.resource;created=true;}
assert.deepEqual(resource.partitionKey.paths,['/workspaceId'],'Unexpected partition key; existing container was not modified');
console.log(JSON.stringify({container:id,database:config.AZURE_COSMOS_DATABASE_NAME,partitionKey:'/workspaceId',created,sourceContainersUnchanged:true},null,2));
