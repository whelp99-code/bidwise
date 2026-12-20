import {createPostgresGenerativeJobsRepository} from './postgres-generative-jobs.mjs';
import {createPostgresGenerativeResultsRepository} from './postgres-generative-results.mjs';

// Native sourceReader, pool, provider configuration and proof are server-owned.
// No environment loading, default consent, automatic retry or public endpoint.
export function createPostgresGenerativeExecutor({pool,sourceReader}={}){
 const results=createPostgresGenerativeResultsRepository({pool,sourceReader});
 const jobs=createPostgresGenerativeJobsRepository({pool,sourceReader,resultWriter:args=>results.saveInTransaction(args)});
 return {...jobs,getResult:args=>results.get(args)};
}
