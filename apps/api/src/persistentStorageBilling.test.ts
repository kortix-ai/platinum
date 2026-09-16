import { expect, test } from 'bun:test';
import { planStorageSlices } from './persistentStorageBilling';
const at = Date.parse('2026-09-01T00:00:00Z');
const row = (extra = {}) => ({ id: '1', org_id: 'o', resource_id: 'v', resource_kind: 'local_volume' as const, capacity_bytes: '1073741824', used_bytes: null, measured_at: null, measured_until: null, retained_at: null, started_at: new Date(at), ended_at: null, settled_through: new Date(at), ...extra });
const epoch = (offset: number, settings = {}) => ({ id: String(offset), effective_at: new Date(at + offset), settings: { 'flags.bill_persistent_storage': true, 'billing.local_volume_gib_hour_micros': 1000, ...settings } });
test('rate changes split history and disabled epochs create no billable slices', () => {
 const p = planStorageSlices(row(), [epoch(0),epoch(1000,{'billing.write_mode':'disabled'}),epoch(5000,{'billing.local_volume_gib_hour_micros':2000})],at+6000);
 expect(p.map(p=>[p.from-at,p.to-at,p.rate])).toEqual([[0,1000,1000],[5000,6000,2000]]);
});
test('shared actual bytes require observation and never extrapolate a stale sample', () => {
 const e=[epoch(0,{'billing.shared_volume_gib_hour_micros':1000})];
 expect(planStorageSlices(row({resource_kind:'shared_volume'}),e,at+3600000)).toEqual([]);
 const p=planStorageSlices(row({resource_kind:'shared_volume',used_bytes:'500',measured_at:new Date(at+1000),measured_until:new Date(at+5000)}),e,at+3600000);
 expect(p.map(p=>[p.from-at,p.to-at,p.bytes])).toEqual([[1000,5000,'500']]);
});
test('authoritative object-fuse observation does not expire for an unchanged dataset', () => {
 const p=planStorageSlices(row({resource_kind:'shared_volume',used_bytes:'1000',measured_at:new Date(at)}),[epoch(0)],at+7200000);
 expect(p[0]!.to).toBe(at+7200000);
});
test('retention grace and UTC month boundary are exact', () => {
 const end=Date.parse('2026-09-02T01:00:00Z');
 const p=planStorageSlices(row({resource_kind:'backup_retention',retained_at:new Date(at)}),[epoch(0)],end);
 expect(p.map(p=>[p.day,p.to-p.from])).toEqual([['2026-09-02',3600000]]);
});
test('newer size interval never charges preceding time', () => {
 const p=planStorageSlices(row({started_at:new Date(at+3000),capacity_bytes:'2147483648'}),[epoch(0)],at+5000);
 expect(p[0]!.from).toBe(at+3000);expect(p[0]!.bytes).toBe('2147483648');
});
test('raw malformed prices and unknown Shared basis cannot bypass registry validation', () => {
 for(const settings of [{'billing.local_volume_gib_hour_micros':1.2},{'billing.local_volume_gib_hour_micros':1000000001},{'billing.local_volume_gib_hour_micros':'1000'},{'billing.shared_volume_basis':'oops'}]) {
  expect(()=>planStorageSlices(row(),[epoch(0,settings)],at+1000)).toThrow('Invalid storage billing epoch');
 }
});
