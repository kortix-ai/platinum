const files=['cpu.stat','cpu.max','cpu.pressure','memory.current','memory.max','memory.events','memory.stat','io.stat','io.pressure'];
export async function capturePhaseStats(pg,phase){
 const began=performance.now();
 const producer={};
 for(const name of files){
  try{producer[name]={available:true,value:await Bun.file('/sys/fs/cgroup/'+name).text()}}
  catch(error){producer[name]={available:false,error:String(error)}}
 }
 const database=await pg`SELECT clock_timestamp() AS observed_at,current_database() AS database,pg_current_wal_lsn()::text AS wal_lsn,pg_current_wal_insert_lsn()::text AS insert_lsn,pg_current_wal_flush_lsn()::text AS flush_lsn,pg_wal_lsn_diff(pg_current_wal_lsn(),'0/0')::text AS wal_position_bytes,pg_wal_lsn_diff(pg_current_wal_insert_lsn(),'0/0')::text AS insert_position_bytes,(SELECT row_to_json(b) FROM pg_stat_bgwriter b) AS bgwriter,(SELECT row_to_json(w) FROM pg_stat_wal w) AS wal,(SELECT json_agg(i) FROM pg_stat_io i) AS io,pg_database_size('pfkv3_template')::text AS template_database_bytes,pg_relation_size(to_regclass('public.sandboxes'))::text AS heap_bytes,pg_total_relation_size(to_regclass('public.sandboxes'))::text AS total_relation_bytes`;
 const postgres={};
 for(const name of files){
  try{const rows=await pg`SELECT pg_read_file(${'/sys/fs/cgroup/'+name},0,1048576,true) AS value`;postgres[name]={available:rows[0].value!==null,value:rows[0].value}}
  catch(error){postgres[name]={available:false,error:String(error)}}
 }
 return {phase,began,completed:performance.now(),producer,postgres,database:[...database],observer:'Boundary-only probes outside offered five-second work. PostgreSQL native cumulative stats may lag; WAL insert/write LSN are immediate. No stat resets, forced stats flush, GUC changes or checkpoint commands.'};
}
