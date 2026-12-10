/*
 * Notebook Navigator - Plugin for Obsidian
 * Copyright (c) 2025-2026 Johan Sanneblad
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { describe, expect, it, vi } from 'vitest';
import { App, TAbstractFile, TFile, TFolder } from 'obsidian';

import {
    archiveOrRestoreFiles,
    archiveOrRestoreFolder,
    collectMovedFolderSelectionUpdates,
    ensureFolderExists,
    isArchiveRootPath,
    isPathInArchive,
    resolveArchiveTargetFolderPath,
    resolveExistingArchiveRoot,
    resolveRestoreTargetFolderPath
} from '../../src/utils/archiveUtils';

function createMockFolder(path: string, children: TAbstractFile[] = []): TFolder {
    const folder = new TFolder();
    folder.path = path;
    folder.name = path === '/' ? '' : (path.split('/').pop() ?? path);
    folder.children = children;
    return folder;
}

function createMockFile(path: string, parent: TFolder): TFile {
    const file = new TFile();
    file.path = path;
    file.name = path.split('/').pop() ?? path;
    file.basename = file.name.replace(/\.[^.]+$/, '');
    file.extension = file.name.includes('.') ? (file.name.split('.').pop() ?? '') : '';
    file.parent = parent;
    return file;
}

function createMockApp(initialEntries: TAbstractFile[] = []) {
    const root = createMockFolder('/');
    const entries = new Map<string, TAbstractFile>([['/', root]]);
    for (const entry of initialEntries) {
        entries.set(entry.path, entry);
        if (!entry.path.includes('/') && entry.path !== '/') {
            root.children.push(entry);
        }
    }

    const createFolder = vi.fn(async (path: string) => {
        const folder = createMockFolder(path);
        entries.set(path, folder);
        if (!path.includes('/')) {
            root.children.push(folder);
        }
        return folder;
    });

    const app = {
        vault: {
            getRoot: () => root,
            getAbstractFileByPath: (path: string) => entries.get(path) ?? null,
            createFolder
        }
    } as unknown as App;

    return { app, root, entries, createFolder };
}

describe('archiveUtils path resolution', () => {
    it('identifies archive root and nested archive paths', () => {
        expect(isArchiveRootPath('_archive')).toBe(true);
        expect(isArchiveRootPath('_archive/GitHub')).toBe(false);
        expect(isPathInArchive('_archive')).toBe(true);
        expect(isPathInArchive('_archive/GitHub/note.md')).toBe(true);
        expect(isPathInArchive('_archive_other/note.md')).toBe(false);
        expect(isPathInArchive('GitHub/note.md')).toBe(false);
    });

    it('preserves full directory tree when archiving and restoring', () => {
        expect(resolveArchiveTargetFolderPath('/')).toBe('_archive');
        expect(resolveArchiveTargetFolderPath('')).toBe('_archive');
        expect(resolveArchiveTargetFolderPath('GitHub/usersd')).toBe('_archive/GitHub/usersd');
        expect(resolveArchiveTargetFolderPath('_archive/GitHub/usersd')).toBe('_archive/GitHub/usersd');

        expect(resolveRestoreTargetFolderPath('_archive')).toBe('/');
        expect(resolveRestoreTargetFolderPath('_archive/GitHub/usersd')).toBe('GitHub/usersd');
    });

    it('preserves leading and trailing spaces in folder names', () => {
        expect(resolveArchiveTargetFolderPath(' Notes ')).toBe('_archive/ Notes ');
        expect(resolveRestoreTargetFolderPath('_archive/ Notes ')).toBe(' Notes ');
    });

    it('reuses existing case-variant archive root folder when present', () => {
        const existingRoot = createMockFolder('_Archive');
        const { app } = createMockApp([existingRoot]);

        expect(resolveExistingArchiveRoot(app)).toBe('_Archive');
    });
});

describe('ensureFolderExists', () => {
    it('creates missing intermediate folders in order', async () => {
        const { app, createFolder } = createMockApp();
        const folder = await ensureFolderExists(app, '_archive/GitHub/usersd');

        expect(folder.path).toBe('_archive/GitHub/usersd');
        expect(createFolder.mock.calls.map(call => call[0])).toEqual(['_archive', '_archive/GitHub', '_archive/GitHub/usersd']);
    });

    it('throws when a file occupies a path segment', async () => {
        const root = createMockFolder('/');
        const blockingFile = createMockFile('_archive', root);
        const { app } = createMockApp([blockingFile]);

        await expect(ensureFolderExists(app, '_archive/GitHub')).rejects.toThrow(/file exists/i);
    });
});

describe('archiveOrRestoreFiles', () => {
    it('groups multi-folder selections by preserved archive destination', async () => {
        const folderA = createMockFolder('GitHub/usersd');
        const folderB = createMockFolder('Homelab');
        const fileA = createMockFile('GitHub/usersd/a.md', folderA);
        const fileB = createMockFile('Homelab/b.md', folderB);
        const { app } = createMockApp([folderA, folderB, fileA, fileB]);

        const moveFilesToFolder = vi.fn(async ({ files }: { files: TFile[]; targetFolder: TFolder }) => ({
            movedCount: files.length,
            skippedCount: 0,
            cancelledCount: 0,
            errors: []
        }));

        const result = await archiveOrRestoreFiles({
            app,
            fileSystemOps: { moveFilesToFolder },
            files: [fileA, fileB],
            mode: 'archive',
            showNotifications: false
        });

        expect(result.movedCount).toBe(2);
        expect(moveFilesToFolder).toHaveBeenCalledTimes(2);
        expect(moveFilesToFolder.mock.calls[0][0].targetFolder.path).toBe('_archive/GitHub/usersd');
        expect(moveFilesToFolder.mock.calls[1][0].targetFolder.path).toBe('_archive/Homelab');
    });

    it('restores archived notes back to their original directory tree', async () => {
        const archivedFolder = createMockFolder('_archive/GitHub/usersd');
        const file = createMockFile('_archive/GitHub/usersd/a.md', archivedFolder);
        const { app } = createMockApp([archivedFolder, file]);

        const moveFilesToFolder = vi.fn(async ({ files }: { files: TFile[]; targetFolder: TFolder }) => ({
            movedCount: files.length,
            skippedCount: 0,
            cancelledCount: 0,
            errors: []
        }));

        const result = await archiveOrRestoreFiles({
            app,
            fileSystemOps: { moveFilesToFolder },
            files: [file],
            mode: 'restore',
            showNotifications: false
        });

        expect(result.movedCount).toBe(1);
        expect(moveFilesToFolder.mock.calls[0][0].targetFolder.path).toBe('GitHub/usersd');
    });

    it('stops moving subsequent destination groups after cancellation and builds fresh selectionContext per group', async () => {
        const folderA = createMockFolder('GitHub/usersd');
        const folderB = createMockFolder('Homelab');
        const fileA = createMockFile('GitHub/usersd/a.md', folderA);
        const fileB = createMockFile('Homelab/b.md', folderB);
        const { app } = createMockApp([folderA, folderB, fileA, fileB]);

        const createSelectionContext = vi.fn(() => undefined);
        const moveFilesToFolder = vi.fn(async () => ({
            movedCount: 0,
            skippedCount: 0,
            cancelledCount: 1,
            errors: []
        }));

        const result = await archiveOrRestoreFiles({
            app,
            fileSystemOps: { moveFilesToFolder },
            files: [fileA, fileB],
            mode: 'archive',
            createSelectionContext,
            showNotifications: false
        });

        expect(result.cancelledCount).toBe(1);
        expect(moveFilesToFolder).toHaveBeenCalledTimes(1);
        expect(createSelectionContext).toHaveBeenCalledTimes(1);

        moveFilesToFolder.mockClear();
        createSelectionContext.mockClear();
        moveFilesToFolder.mockResolvedValue({
            movedCount: 1,
            skippedCount: 0,
            cancelledCount: 0,
            errors: []
        });

        await archiveOrRestoreFiles({
            app,
            fileSystemOps: { moveFilesToFolder },
            files: [fileA, fileB],
            mode: 'archive',
            createSelectionContext,
            showNotifications: false
        });

        expect(moveFilesToFolder).toHaveBeenCalledTimes(2);
        expect(createSelectionContext).toHaveBeenCalledTimes(2);
    });
});

describe('archiveOrRestoreFolder', () => {
    it('moves a folder directly under _archive preserving parent path when destination does not exist', async () => {
        const githubFolder = createMockFolder('GitHub');
        const usersdFolder = createMockFolder('GitHub/usersd');
        usersdFolder.parent = githubFolder;
        const { app } = createMockApp([githubFolder, usersdFolder]);

        const moveFolderToTarget = vi.fn(async (folder: TFolder, targetFolder: TFolder) => ({
            oldPath: folder.path,
            newPath: `${targetFolder.path}/${folder.name}`,
            targetFolder
        }));

        const outcome = await archiveOrRestoreFolder({
            app,
            fileSystemOps: { moveFolderToTarget },
            folder: usersdFolder,
            mode: 'archive'
        });

        expect(outcome.status).toBe('moved');
        expect(moveFolderToTarget).toHaveBeenCalledTimes(1);
        expect(moveFolderToTarget.mock.calls[0][1].path).toBe('_archive/GitHub');
    });

    it('rejects archiving a folder when the archive destination already exists', async () => {
        const githubFolder = createMockFolder('GitHub');
        const usersdFolder = createMockFolder('GitHub/usersd');
        usersdFolder.parent = githubFolder;
        const existingArchiveDest = createMockFolder('_archive/GitHub/usersd');
        const { app } = createMockApp([githubFolder, usersdFolder, existingArchiveDest]);

        const moveFolderToTarget = vi.fn();
        const outcome = await archiveOrRestoreFolder({
            app,
            fileSystemOps: { moveFolderToTarget },
            folder: usersdFolder,
            mode: 'archive'
        });

        expect(outcome.status).toBe('error');
        expect(moveFolderToTarget).not.toHaveBeenCalled();
    });

    it('restores a folder from _archive back to its original parent path', async () => {
        const archiveRoot = createMockFolder('_archive');
        const archivedGitHub = createMockFolder('_archive/GitHub');
        archivedGitHub.parent = archiveRoot;
        const archivedUsersd = createMockFolder('_archive/GitHub/usersd');
        archivedUsersd.parent = archivedGitHub;
        const { app } = createMockApp([archiveRoot, archivedGitHub, archivedUsersd]);

        const moveFolderToTarget = vi.fn(async (folder: TFolder, targetFolder: TFolder) => ({
            oldPath: folder.path,
            newPath: `${targetFolder.path}/${folder.name}`,
            targetFolder
        }));

        const outcome = await archiveOrRestoreFolder({
            app,
            fileSystemOps: { moveFolderToTarget },
            folder: archivedUsersd,
            mode: 'restore'
        });

        expect(outcome.status).toBe('moved');
        expect(moveFolderToTarget).toHaveBeenCalledTimes(1);
        expect(moveFolderToTarget.mock.calls[0][1].path).toBe('GitHub');
    });

    it('refuses to archive vault root or _archive itself', async () => {
        const archiveRoot = createMockFolder('_archive');
        const { app, root } = createMockApp([archiveRoot]);
        const ops = { moveFolderToTarget: vi.fn() };

        expect((await archiveOrRestoreFolder({ app, fileSystemOps: ops, folder: root, mode: 'archive' })).status).toBe('noop');
        expect((await archiveOrRestoreFolder({ app, fileSystemOps: ops, folder: archiveRoot, mode: 'archive' })).status).toBe('noop');
    });
});

describe('collectMovedFolderSelectionUpdates', () => {
    it('maps affected selected files to their new paths and evaluates current-list membership', () => {
        const retainedFile = createMockFile('_archive/Projects/A/keep.md');
        const droppedFile = createMockFile('_archive/Projects/A/sub/drop.md');
        const unrelatedFile = createMockFile('Other/note.md');
        const { app } = createMockApp([retainedFile, droppedFile, unrelatedFile]);

        const updates = collectMovedFolderSelectionUpdates({
            app,
            selectedFilePaths: new Set([
                'Projects/A/keep.md',
                'Projects/A/sub/drop.md',
                'Other/note.md',
                'Projects/A/missing.md'
            ]),
            oldFolderPath: 'Projects/A',
            newFolderPath: '_archive/Projects/A',
            isFileInCurrentList: file => file.path === '_archive/Projects/A/keep.md'
        });

        expect(updates).toEqual([
            { file: retainedFile, originalPath: 'Projects/A/keep.md', inCurrentList: true },
            { file: droppedFile, originalPath: 'Projects/A/sub/drop.md', inCurrentList: false }
        ]);
    });
});
