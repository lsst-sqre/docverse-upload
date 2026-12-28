import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { list as listTar } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTarball } from '../src/tarball.js';

// `createTarball` lists the source directory and hands the names to tar. A
// test sets `ghost.name` to add a name that is not on disk to that listing,
// which stands in for a file deleted between the listing and the packing.
// tar reads the file system itself, without this mock.
const ghost = vi.hoisted(() => ({ name: undefined as string | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: async (path: string): Promise<string[]> => {
      const names = await actual.readdir(path);
      return ghost.name === undefined ? names : [...names, ghost.name];
    },
  };
});

let srcDir = '';

beforeEach(async () => {
  srcDir = await mkdtemp(join(tmpdir(), 'docverse-tar-src-'));
});

afterEach(async () => {
  ghost.name = undefined;
  if (srcDir) await rm(srcDir, { recursive: true, force: true });
});

async function listEntries(tarPath: string): Promise<string[]> {
  const entries: string[] = [];
  await listTar({ file: tarPath, onReadEntry: (entry) => entries.push(entry.path) });
  return entries.sort();
}

describe('createTarball', () => {
  it('produces a gzipped tarball of the directory contents', async () => {
    await mkdir(join(srcDir, 'sub'), { recursive: true });
    await writeFile(join(srcDir, 'index.html'), 'hello\n');
    await writeFile(join(srcDir, 'sub', 'page.html'), 'world\n');

    const result = await createTarball(srcDir);
    try {
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(result.excludedCount).toBe(0);
      expect(await listEntries(result.path)).toEqual(['index.html', 'sub/', 'sub/page.html']);
    } finally {
      await result.cleanup();
    }
  });

  it('drops excluded build-cache paths at any depth and reports the count', async () => {
    await mkdir(join(srcDir, '.doctrees'), { recursive: true });
    await mkdir(join(srcDir, 'sub', '.doctrees'), { recursive: true });
    await writeFile(join(srcDir, 'index.html'), 'hello\n');
    await writeFile(join(srcDir, '.buildinfo'), 'config: abc\n');
    await writeFile(join(srcDir, '.doctrees', 'environment.pickle'), 'pickle\n');
    await writeFile(join(srcDir, 'sub', '.doctrees', 'x'), 'x\n');

    const result = await createTarball(srcDir);
    try {
      expect(await listEntries(result.path)).toEqual(['index.html', 'sub/']);
      // .buildinfo, .doctrees/ and sub/.doctrees/ — excluded directories are
      // counted once and never descended into.
      expect(result.excludedCount).toBe(3);
    } finally {
      await result.cleanup();
    }
  });

  it('refuses an empty directory', async () => {
    await expect(createTarball(srcDir)).rejects.toThrow(/empty/);
  });

  it('refuses a directory containing only excluded paths and creates no tarball', async () => {
    await mkdir(join(srcDir, '.doctrees'), { recursive: true });
    await writeFile(join(srcDir, '.doctrees', 'environment.pickle'), 'pickle\n');
    await writeFile(join(srcDir, '.buildinfo'), 'config: abc\n');

    const before = await listTmpDirs();
    await expect(createTarball(srcDir)).rejects.toThrow(/empty/);
    expect(await listTmpDirs()).toEqual(before);
  });

  it('refuses a directory whose only files are nested under excluded paths', async () => {
    await mkdir(join(srcDir, 'sub', '.doctrees'), { recursive: true });
    await writeFile(join(srcDir, 'sub', '.doctrees', 'environment.pickle'), 'pickle\n');
    await writeFile(join(srcDir, 'sub', '.buildinfo'), 'config: abc\n');

    const before = await listTmpDirs();
    await expect(createTarball(srcDir)).rejects.toThrow(/empty/);
    expect(await listTmpDirs()).toEqual(before);
  });

  // tar reports a path that is gone when it comes to read it as a warning and
  // leaves it out. An upload with a file missing must fail instead.
  it('fails when a listed path no longer exists and leaves no tarball', async () => {
    await writeFile(join(srcDir, 'index.html'), 'hello\n');
    const before = await listTmpDirs();
    ghost.name = 'vanished.html';

    await expect(createTarball(srcDir)).rejects.toMatchObject({
      code: 'ENOENT',
      message: expect.stringContaining('vanished.html'),
    });

    ghost.name = undefined;
    expect(await listTmpDirs()).toEqual(before);
  });

  // A FIFO cannot be archived. tar skips it with a warning of another kind,
  // which is not a reason to fail the upload.
  it.skipIf(process.platform === 'win32')('skips a FIFO without failing', async () => {
    await mkdir(join(srcDir, 'sub'), { recursive: true });
    await writeFile(join(srcDir, 'index.html'), 'hello\n');
    await writeFile(join(srcDir, 'sub', 'page.html'), 'world\n');
    execFileSync('mkfifo', [join(srcDir, 'sub', 'pipe')]);

    const result = await createTarball(srcDir);
    try {
      expect(result.excludedCount).toBe(0);
      expect(await listEntries(result.path)).toEqual(['index.html', 'sub/', 'sub/page.html']);
    } finally {
      await result.cleanup();
    }
  });
});

// Temp dirs created by createTarball: the `docverse-upload-` prefix followed by
// mkdtemp's six random characters. The pattern is exact so that other test
// files' temp dirs (e.g. `docverse-upload-test-XXXXXX` from inputs.test.ts,
// running in a parallel worker) cannot make this list flap.
async function listTmpDirs(): Promise<string[]> {
  const names = await readdir(tmpdir());
  return names.filter((name) => /^docverse-upload-[A-Za-z0-9]{6}$/.test(name)).sort();
}
