import { expect, test } from 'bun:test'
import { parseUnifiedDiff } from './unifiedPatch.js'

test('parseUnifiedDiff parses multi-file git diff including rename, add, delete, and binary', () => {
  const sample = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    ' const x = 1',
    '-const y = 2',
    '+const y = 3',
    ' const z = 4',
    'diff --git a/old.md b/new.md',
    'similarity index 90%',
    'rename from old.md',
    'rename to new.md',
    '--- a/old.md',
    '+++ b/new.md',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/added.txt b/added.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/added.txt',
    '@@ -0,0 +1,2 @@',
    '+hello',
    '+world',
    'diff --git a/logo.png b/logo.png',
    'Binary files a/logo.png and b/logo.png differ',
  ].join('\n')

  const files = parseUnifiedDiff(sample)
  expect(files).toHaveLength(4)

  expect(files[0].displayPath).toBe('src/a.ts')
  expect(files[0].status).toBe('modified')
  expect(files[0].addedLines).toBe(1)
  expect(files[0].removedLines).toBe(1)

  expect(files[1].status).toBe('renamed')
  expect(files[1].oldPath).toBe('old.md')
  expect(files[1].newPath).toBe('new.md')

  expect(files[2].status).toBe('added')
  expect(files[2].oldPath).toBe('/dev/null')
  expect(files[2].addedLines).toBe(2)

  expect(files[3].isBinary).toBe(true)
})

test('parseUnifiedDiff sets /dev/null sides for new/deleted file modes and handles empty new file', () => {
  const sample = [
    'diff --git a/empty-new.md b/empty-new.md',
    'new file mode 100644',
    'diff --git a/gone.ts b/gone.ts',
    'deleted file mode 100644',
    '--- a/gone.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
  ].join('\n')

  const files = parseUnifiedDiff(sample)
  expect(files).toHaveLength(2)

  expect(files[0].displayPath).toBe('empty-new.md')
  expect(files[0].status).toBe('added')
  expect(files[0].oldPath).toBe('/dev/null')
  expect(files[0].hunks).toHaveLength(0)

  expect(files[1].displayPath).toBe('gone.ts')
  expect(files[1].status).toBe('deleted')
  expect(files[1].newPath).toBe('/dev/null')
  expect(files[1].removedLines).toBe(1)
})

test('parseUnifiedDiff parses plain diff -u header', () => {
  const sample = [
    '--- a.txt',
    '+++ b.txt',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
  ].join('\n')
  const files = parseUnifiedDiff(sample)
  expect(files).toHaveLength(1)
  expect(files[0].hunks[0].rows).toHaveLength(2)
  expect(files[0].hunks[0].rows[1].kind).toBe('modify')
})
