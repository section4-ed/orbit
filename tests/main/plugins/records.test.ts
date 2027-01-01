// @vitest-environment node
import { connector } from './sampleConnector'
import { expect, it } from 'vitest'
import { setNativeRef } from '../../../src/main/store/runs'
import { migrate, openDb, transaction } from '../../../src/main/store/db'
import { projectRecords, rekeyRecords } from '../../../src/main/plugins/records'
import { publicRef } from '../../../src/main/plugins/cards'
import { PluginStore } from '../../../src/main/store/plugins'
import { parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import sample from '../../../examples/session-shortcut/manifest.json'

it('requires the complete declared read grant on the experimental API and keeps unprivileged plugins unchanged', () => {
  const manifest = { ...sample, connector, grants: PROJECT_GRANTS }
  expect(parseManifest(manifest, '0.0.2')).toEqual(manifest)
  expect(() => parseManifest(manifest, '1.0.0')).toThrow()
  expect(() => parseManifest({ ...manifest, grants:[...PROJECT_GRANTS, 'background'] }, '0.0.2')).toThrow()
  expect(parseManifest(sample,'0.0.2').grants).toBeUndefined()
})

it('separates accounts, refuses stale writes and rekeys old decisions while disabled', () => {
  const db = openDb(':memory:')
  const source = '123:456:plugin'
  const ref = publicRef(source, 'run:1')
  const next = publicRef(source, 'codex:1')
  db.exec("INSERT INTO plugin_installations VALUES('123:456:plugin','{}')")
  const records = projectRecords(db, source, { workspaceId:'w',userId:'me' })
  const entry = { primary:null,directProjectId:null,related:[],source:'manual',order:10,revision:1 }
  const input = { revision:0,book:{entries:{[ref]:entry}},anchor:{ref} }
  const save = () => records.save(input, new Set([ref]), new Map())
  expect(save()).toBe(1)
  expect(save).toThrow('conflict')
  const other = projectRecords(db, source, {workspaceId:'w',userId:'different'})
  expect(other.current().book.entries).toEqual({})
  expect(() => other.save(input,new Set([ref]), new Map())).toThrow()
  rekeyRecords(db, 'run:1', 'codex:1')
  expect(records.current()).toMatchObject({revision:2,book:{entries:{[next]:entry}},anchor:{ref:next}})
  new PluginStore(db,'unused').remove(source)
  expect(records.current().revision).toBe(0)
  expect(db.prepare('SELECT source FROM plugin_erased').get()?.source).toBe(source)
  db.close()
})

it('restores retained records only for the approved source and rekeys while uninstalled', () => {
  const db = openDb(':memory:')
  const store = new PluginStore(db,'unused')
  const source = '123:456:plugin'
  const ref = publicRef(source,'run:1')
  const updated = publicRef(source,'codex:1')
  const install = (ownerId: string) => store.save({
    active: { source:{repositoryId:'123',ownerId,pluginId:'plugin'}, publisher:'demo', repository:'demo/plugin',
      tag:'v1.0.0', digest:'a'.repeat(64), url:'https://github.com/demo/plugin',
      manifest:parseManifest({...sample, id:'plugin',connector, grants: PROJECT_GRANTS},'0.0.2') },
    previous:null, enabled:true, working:true, approval:{kind:'signed'},
  })
  install('456')
  const records = projectRecords(db,source,{workspaceId:'w', userId:'u'})
  records.save({revision:0,book:{entries:{}},anchor:{ref}},new Set(),new Map())
  store.remove(source, true)
  expect(records.current().revision).toBe(0)
  rekeyRecords(db,'run:1','codex:1')
  install('789')
  expect(records.current().revision).toBe(0)
  store.remove('123:789:plugin')
  install('456')
  expect(records.current()).toMatchObject({revision:2,anchor:{ref:updated}})
  store.remove(source)
  install('456')
  expect(records.current().revision).toBe(0)
  db.close()
})

it('requires the saved launch to match the host receipt, including order and destination', () => {
  const db = openDb(':memory:')
  try {
    db.exec("INSERT INTO plugin_installations VALUES('123:456:plugin','{}')")
    const records = projectRecords(db,'123:456:plugin',{workspaceId:'w',userId:'me'})
    const origin = {primary:'11111111-1111-4111-8111-111111111111',directProjectId:null,order:12}
    const origins = new Map([['root', origin]])
    const entry = {...origin,source:'launch',revision:0,related:[]}
    const save = (root: unknown) => records.save({revision:0, book:{entries:{root}}},new Set(['root']),origins)
    expect(() => save({...entry,order:13})).toThrow('conflict')
    expect(() => save({...entry,primary:'22222222-2222-4222-8222-222222222222'})).toThrow('conflict')
    expect(() => save({...entry,related:[entry.primary]})).toThrow('conflict')
    expect(save(entry)).toBe(1)
  } finally { db.close() }
})

it('reads no active or retained payload for an unrelated native reference', () => {
  const db = openDb(':memory:')
  try {
    const store = new PluginStore(db, 'unused')
    for (const source of ['1:2:active', '1:2:retained']) {
      db.prepare("INSERT INTO plugin_installations VALUES(?, '{}')").run(source)
      for (const userId of ['me', 'other']) {
        const records = projectRecords(db, source, { workspaceId: 'team', userId })
        const key = source.endsWith('active') && userId === 'me' ? 'codex:native' : userId
        records.save({ revision: 0, book: { entries: {} }, anchor: { ref: publicRef(source, key) } }, new Set(), new Map())
      }
      if (source.endsWith('retained')) store.remove(source, true)
    }
    // Instrument the payload column itself: filtering inside SQLite counts as a read too.
    const reads = new Set<string>()
    let accounts = 0
    db.function('countRead', (source, account, value) => { reads.add(`${source}/${account}`); return value })
    db.function('visit', _account => { accounts++; return 1 })
    for (const table of ['plugin_records', 'plugin_retained_records']) {
      db.exec(`ALTER TABLE ${table} RENAME TO saved_${table};
        CREATE TEMP VIEW ${table} AS
          SELECT rowid,source,workspace,account,revision,countRead(source,account,payload) AS payload
          FROM saved_${table} WHERE visit(account);
        CREATE TEMP TRIGGER write_${table} INSTEAD OF UPDATE ON ${table} BEGIN
          UPDATE saved_${table} SET revision=new.revision,payload=new.payload WHERE rowid=old.rowid;
        END`)
    }
    db.exec("INSERT INTO runs(id,provider,instruction,status) VALUES('fresh','codex','check','idle')")
    setNativeRef(db, 'fresh', 'native')
    expect(reads.size).toBe(0)
    expect(accounts).toBeLessThanOrEqual(2) // At most one account per source.
    setNativeRef(db, 'fresh', 'replacement')
    expect([...reads]).toEqual(['1:2:active/me'])
    const active = projectRecords(db, '1:2:active', { workspaceId: 'team', userId: 'me' })
    expect(active.current().anchor).toEqual({ ref: publicRef('1:2:active', 'codex:replacement') })
  } finally { db.close() }
})

it('indexes legacy books once and preserves manual choices, anchors and transactions', () => {
  const db = openDb(':memory:')
  try {
    db.exec('DROP TABLE plugin_record_refs')
    const source = '1:2:sample'
    const retained = '1:2:retained'
    const old = publicRef(source, 'run:a')
    const next = publicRef(source, 'codex:b')
    const last = publicRef(source, 'codex:c')
    const manual = { source: 'manual', order: 1, revision: 1, primary: null, directProjectId: null, related: [] }
    const original = { book: { entries: { [old]: manual, [next]: { ...manual, source: 'title' } } }, anchor: { ref: old } }
    db.prepare("INSERT INTO plugin_installations VALUES(?, '{}')").run(source)
    db.prepare("INSERT INTO plugin_records VALUES(?,?,'team','me',3,?)").run(source, source, JSON.stringify(original))
    db.prepare("INSERT INTO plugin_retained_records VALUES(?,?,'team','me',5,?)").run(retained, retained,
      JSON.stringify({ book: { entries: {} }, anchor: { ref: publicRef(retained, 'run:a') } }))
    db.prepare("INSERT INTO plugin_retained_records VALUES(?,?,'team','broken',1,?)").run(retained, retained,
      JSON.stringify({ book: { entries: null } }))
    migrate(db)
    migrate(db)
    const records = projectRecords(db, source, { workspaceId: 'team', userId: 'me' })
    expect(() => transaction(db, () => {
      rekeyRecords(db, 'run:a', 'codex:b')
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(records.current()).toEqual({ ...original, revision: 3 })
    rekeyRecords(db, 'run:a', 'codex:b')
    rekeyRecords(db, 'codex:b', 'codex:c')
    expect(records.current()).toEqual({ revision: 5, book: { entries: { [last]: manual } }, anchor: { ref: last } })
    expect(db.prepare("SELECT revision,payload FROM plugin_retained_records WHERE account='broken'").get()).toEqual({
      revision: 1, payload: JSON.stringify({ book: { entries: null } }),
    })
    expect(db.prepare("SELECT revision,payload FROM plugin_retained_records WHERE account='me'").get()).toEqual({
      revision: 7, payload: JSON.stringify({ book: { entries: {} }, anchor: { ref: publicRef(retained, 'codex:c') } }),
    })
    expect(db.prepare('SELECT ref FROM plugin_record_refs WHERE source=?').all(source)).toEqual([{ ref: last }])
    new PluginStore(db, 'unused').remove(source)
    expect(db.prepare('SELECT source FROM plugin_record_refs').all()).toEqual([{ source: retained }])
  } finally { db.close() }
})

it('keeps the index in sync when a saved anchor moves away from a linked card', () => {
  const db = openDb(':memory:')
  try {
    const source = '1:2:sample'
    db.prepare("INSERT INTO plugin_installations VALUES(?, '{}')").run(source)
    const records = projectRecords(db, source, { workspaceId: 'team', userId: 'me' })
    const ref = publicRef(source, 'run:a')
    const entry = { primary: null, directProjectId: null, related: [], source: 'manual', order: 1, revision: 1 }
    const book = { entries: { [ref]: entry } }
    let writes = 0
    db.function('countWrite', () => ++writes)
    for (const event of ['INSERT', 'DELETE']) {
      db.exec(`CREATE TEMP TRIGGER count_${event} BEFORE ${event} ON plugin_record_refs BEGIN SELECT countWrite(); END`)
    }
    for (const [revision, anchor] of [{ ref }, { ref }, { ref: publicRef(source, 'run:b') }, null, { ref: 'other' }].entries()) {
      records.save({ revision, book, anchor }, new Set([ref]), new Map())
    }
    expect(writes).toBe(3) // Add the link once, then add and remove the separate anchor.
    expect(db.prepare('SELECT ref FROM plugin_record_refs').all()).toEqual([{ ref }])
    rekeyRecords(db, 'run:a', 'codex:b')
    expect(records.current().book.entries).toEqual({ [publicRef(source, 'codex:b')]: entry })
  } finally { db.close() }
})

it('repairs references after an older build changes or erases records', () => {
  const db = openDb(':memory:')
  try {
    const source = '1:2:sample'
    db.prepare("INSERT INTO plugin_installations VALUES(?, '{}')").run(source)
    const records = projectRecords(db, source, { workspaceId: 'team', userId: 'me' })
    const book = { entries: {} }
    expect(() => records.save({ revision: 0, book: { entries: new Date() } }, new Set(), new Map())).toThrow('conflict')
    records.save({ revision: 0, book, anchor: { ref: publicRef(source, 'run:a') } }, new Set(), new Map())
    expect(db.prepare('SELECT * FROM plugin_refs_pending').all()).toEqual([])
    // The previous version writes the payload alone, and may have stored malformed entries.
    const legacy = { book: { entries: null }, anchor: { ref: publicRef(source, 'run:b') } }
    db.prepare('UPDATE plugin_records SET payload=?').run(JSON.stringify(legacy))
    migrate(db)
    rekeyRecords(db, 'run:b', 'codex:c')
    expect(records.current().anchor).toEqual({ ref: publicRef(source, 'codex:c') })
    expect(db.prepare('SELECT ref FROM plugin_record_refs').all()).toEqual([{ ref: publicRef(source, 'codex:c') }])
    db.exec('DELETE FROM plugin_installations')
    migrate(db)
    expect(db.prepare('SELECT * FROM plugin_record_refs').all()).toEqual([])
  } finally { db.close() }
})
