import {
  describe,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  it
} from '@jest/globals';

import {
  TestDatabase,
  createAndInitializeDB,
  closeMainDb
} from './db-testing.js';

const keyDigits = 'a'.repeat(64);

// Checks the admin and legacy namespaces, and that users and groups
// cannot get the same, a differently cased, or an invalid name
describe('Namespaces of users and groups', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createAndInitializeDB('db_namespace', 0, false);
  });

  afterAll(async () => {
    if (db) {
      return db.close();
    }
  });

  afterEach(async () => {
    return db.rollback();
  });

  it('Should have the admin user and the legacy group', async () => {
    const result = await db.query({
      text: 'SELECT name, type FROM Namespace ORDER BY id'
    });
    expect(result.rows).toEqual([
      { name: 'admin', type: 'u' },
      { name: 'legacy', type: 'g' }
    ]);
  });

  it('Should have admin as admin of the legacy group', async () => {
    const result = await db.query({
      text: `SELECT a.name AS account, g.name AS grp, m.role
               FROM GroupMembership m
                 JOIN Namespace a ON a.id = m.accountId
                 JOIN Namespace g ON g.id = m.groupId`
    });
    expect(result.rows).toEqual([
      { account: 'admin', grp: 'legacy', role: 'admin' }
    ]);
  });

  it('Should not allow a group with the name of a user', async () => {
    await expect(
      db.query({
        text: `INSERT INTO Namespace (name, type) VALUES ('admin', 'g')`
      })
    ).rejects.toThrow();
  });

  it('Should not allow names that only differ in case', async () => {
    await expect(
      db.query({
        text: `INSERT INTO Namespace (name, type) VALUES ('LEGACY', 'g')`
      })
    ).rejects.toThrow();
  });

  it('Should not allow names that are not a valid slug', async () => {
    await expect(
      db.query({
        text: `INSERT INTO Namespace (name, type) VALUES ('my name', 'u')`
      })
    ).rejects.toThrow();
  });

  it('Should not allow a user account for a group namespace', async () => {
    await expect(
      db.query({
        text: `INSERT INTO UserAccount (id)
                 SELECT id FROM Namespace WHERE name = 'legacy'`
      })
    ).rejects.toThrow();
  });
});

// Checks recording and finding projects, and that names and slugs
// only need to be unique within a namespace
describe('Projects in namespaces', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createAndInitializeDB('db_namespace_project', 0, false);
  });

  afterAll(async () => {
    if (db) {
      return db.close();
    }
  });

  afterEach(async () => {
    return db.rollback();
  });

  it('Should record a new project in the legacy namespace', async () => {
    const project = await db.recordProject('legacy', 'Test Project');
    expect(project.slug).toEqual('Test-Project');
    expect(project.namespacename).toEqual('legacy');
    expect(project.requiresapikey).toBe(true);
    expect(project.apikey).toBeNull();
  });

  it('Recording the same, again, should not add it to the db', async () => {
    const first = await db.recordProject('legacy', 'Test Project');
    db.clearCache();
    const second = await db.recordProject('legacy', 'Test Project');
    expect(second.id).toEqual(first.id);

    const result = await db.query({ text: 'SELECT * FROM Project' });
    expect(result.rowCount).toEqual(1);
  });

  it('But, recording the same for another namespace, should', async () => {
    await db.query({
      text: `INSERT INTO Namespace (name, type) VALUES ('test-user', 'u')`
    });
    await db.query({
      text: `INSERT INTO UserAccount (id)
               SELECT id FROM Namespace WHERE name = 'test-user'`
    });

    const legacyProject = await db.recordProject('legacy', 'Test Project');
    const testUserProject = await db.recordProject('test-user', 'Test Project');
    expect(testUserProject.id).not.toEqual(legacyProject.id);
    expect(testUserProject.namespacename).toEqual('test-user');
  });

  it('Should find a project by namespace and slug, ignoring case', async () => {
    const recorded = await db.recordProject('legacy', 'Test Project');
    const found = await db.getProjectBySlugs('LEGACY', 'test-project');
    expect(found?.id).toEqual(recorded.id);
  });

  it('Should not allow the same slug twice in a namespace', async () => {
    await db.recordProject('legacy', 'Test Project');
    await expect(
      db.query({
        text: `INSERT INTO Project (name, slug, namespaceId)
                 SELECT 'Other', 'test-project', id
                   FROM Namespace WHERE name = 'legacy'`
      })
    ).rejects.toThrow();
  });
});

// Checks that namespace keys need the rdbn_ prefix
// and project keys the rdbp_ prefix
describe('API keys of namespaces and projects', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createAndInitializeDB('db_namespace_api_key', 0, false);
  });

  afterAll(async () => {
    if (db) {
      return db.close();
    }
  });

  afterEach(async () => {
    return db.rollback();
  });

  it('Should accept a namespace key with the namespace prefix', async () => {
    await db.query({
      text: `UPDATE Namespace SET apiKey = $1 WHERE name = 'legacy'`,
      values: [`rdbn_${keyDigits}`]
    });
    const result = await db.query({
      text: `SELECT apiKey FROM Namespace WHERE name = 'legacy'`
    });
    expect(result.rows[0].apikey).toEqual(`rdbn_${keyDigits}`);
  });

  it('Should not accept a namespace key with the project prefix', async () => {
    await expect(
      db.query({
        text: `UPDATE Namespace SET apiKey = $1 WHERE name = 'legacy'`,
        values: [`rdbp_${keyDigits}`]
      })
    ).rejects.toThrow();
  });

  it('Should not accept a project key with the namespace prefix', async () => {
    const project = await db.recordProject('legacy', 'Test Project');
    await expect(
      db.query({
        text: 'UPDATE Project SET apiKey = $1 WHERE id = $2',
        values: [`rdbn_${keyDigits}`, project.id]
      })
    ).rejects.toThrow();
  });
});

afterAll(async () => {
  return closeMainDb();
});
