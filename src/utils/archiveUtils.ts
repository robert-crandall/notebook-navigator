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

import { App, TFile, TFolder, normalizePath } from 'obsidian';

import type { MovedFileSelectionUpdate } from '../context/selection/types';
import type { FileSystemOperations } from '../services/FileSystemService';
import type { MoveFilesResult, MoveFilesSelectionContext, MoveFolderResult } from '../services/fileSystem/types';
import { getErrorMessage } from './errorUtils';
import { showNotice } from './noticeUtils';

export const DEFAULT_ARCHIVE_FOLDER = '_archive';

export type ArchiveMode = 'archive' | 'restore';

export function normalizeArchiveRoot(archiveRoot = DEFAULT_ARCHIVE_FOLDER): string {
    const normalized = normalizePath(archiveRoot).replace(/^\/+|\/+$/g, '');
    return normalized || DEFAULT_ARCHIVE_FOLDER;
}

export function resolveExistingArchiveRoot(app: App, archiveRoot = DEFAULT_ARCHIVE_FOLDER): string {
    const root = normalizeArchiveRoot(archiveRoot);
    if (root.includes('/')) {
        return root;
    }
    const vaultRoot = app.vault.getRoot();
    if (!vaultRoot || !Array.isArray(vaultRoot.children)) {
        return root;
    }
    const exactMatch = vaultRoot.children.find(child => child instanceof TFolder && child.name === root);
    if (exactMatch) {
        return exactMatch.name;
    }
    const lowerRoot = root.toLowerCase();
    const caseInsensitiveMatch = vaultRoot.children.find(child => child instanceof TFolder && child.name.toLowerCase() === lowerRoot);
    return caseInsensitiveMatch ? caseInsensitiveMatch.name : root;
}

export function isArchiveRootPath(path: string, archiveRoot = DEFAULT_ARCHIVE_FOLDER): boolean {
    const root = normalizeArchiveRoot(archiveRoot);
    return normalizePath(path) === root;
}

export function isPathInArchive(path: string, archiveRoot = DEFAULT_ARCHIVE_FOLDER): boolean {
    const root = normalizeArchiveRoot(archiveRoot);
    const normalized = normalizePath(path);
    return normalized === root || normalized.startsWith(`${root}/`);
}

export function resolveArchiveTargetFolderPath(sourceParentPath: string, archiveRoot = DEFAULT_ARCHIVE_FOLDER): string {
    const root = normalizeArchiveRoot(archiveRoot);
    const normalizedParent = normalizePath(sourceParentPath).replace(/^\/+|\/+$/g, '');
    if (!normalizedParent) {
        return root;
    }
    if (isPathInArchive(normalizedParent, root)) {
        return normalizedParent;
    }
    return `${root}/${normalizedParent}`;
}

export function resolveRestoreTargetFolderPath(sourceParentPath: string, archiveRoot = DEFAULT_ARCHIVE_FOLDER): string {
    const root = normalizeArchiveRoot(archiveRoot);
    const normalizedParent = normalizePath(sourceParentPath).replace(/^\/+|\/+$/g, '');
    if (!normalizedParent || normalizedParent === root) {
        return '/';
    }
    if (normalizedParent.startsWith(`${root}/`)) {
        const relative = normalizedParent.slice(root.length + 1);
        return relative || '/';
    }
    return normalizedParent;
}

export async function ensureFolderExists(app: App, folderPath: string): Promise<TFolder> {
    const normalized = normalizePath(folderPath).replace(/^\/+|\/+$/g, '');
    if (!normalized) {
        return app.vault.getRoot();
    }

    const segments = normalized.split('/').filter(Boolean);
    let currentPath = '';
    let currentFolder: TFolder = app.vault.getRoot();

    for (const segment of segments) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const existing = app.vault.getAbstractFileByPath(currentPath);
        if (existing instanceof TFolder) {
            currentFolder = existing;
            continue;
        }
        if (existing) {
            throw new Error(`Cannot create folder "${currentPath}" because a file exists at that path.`);
        }

        try {
            currentFolder = await app.vault.createFolder(currentPath);
        } catch (error) {
            const afterRace = app.vault.getAbstractFileByPath(currentPath);
            if (afterRace instanceof TFolder) {
                currentFolder = afterRace;
            } else {
                throw error;
            }
        }
    }

    return currentFolder;
}

export interface ArchiveOrRestoreFilesParams {
    app: App;
    fileSystemOps: Pick<FileSystemOperations, 'moveFilesToFolder'>;
    files: TFile[];
    mode: ArchiveMode;
    createSelectionContext?: () => MoveFilesSelectionContext | undefined;
    archiveRoot?: string;
    showNotifications?: boolean;
}

export async function archiveOrRestoreFiles(params: ArchiveOrRestoreFilesParams): Promise<MoveFilesResult> {
    const {
        app,
        fileSystemOps,
        files,
        mode,
        createSelectionContext,
        archiveRoot = DEFAULT_ARCHIVE_FOLDER,
        showNotifications = true
    } = params;
    const root = resolveExistingArchiveRoot(app, archiveRoot);

    const eligibleFiles = files.filter(file => (mode === 'archive' ? !isPathInArchive(file.path, root) : isPathInArchive(file.path, root)));
    const aggregate: MoveFilesResult = {
        movedCount: 0,
        skippedCount: 0,
        cancelledCount: 0,
        errors: []
    };

    if (eligibleFiles.length === 0) {
        return aggregate;
    }

    const groupedByTarget = new Map<string, TFile[]>();
    for (const file of eligibleFiles) {
        const parentPath = file.parent?.path ?? '';
        const targetFolderPath =
            mode === 'archive' ? resolveArchiveTargetFolderPath(parentPath, root) : resolveRestoreTargetFolderPath(parentPath, root);
        const bucket = groupedByTarget.get(targetFolderPath);
        if (bucket) {
            bucket.push(file);
        } else {
            groupedByTarget.set(targetFolderPath, [file]);
        }
    }

    for (const [targetFolderPath, groupFiles] of groupedByTarget.entries()) {
        try {
            const targetFolder = await ensureFolderExists(app, targetFolderPath);
            const result = await fileSystemOps.moveFilesToFolder({
                files: groupFiles,
                targetFolder,
                selectionContext: createSelectionContext?.(),
                showNotifications: false
            });
            aggregate.movedCount += result.movedCount;
            aggregate.skippedCount += result.skippedCount;
            aggregate.cancelledCount += result.cancelledCount;
            aggregate.errors.push(...result.errors);
            if (result.cancelledCount > 0) {
                break;
            }
        } catch (error) {
            for (const file of groupFiles) {
                aggregate.errors.push({ file, error });
            }
        }
    }

    if (showNotifications) {
        const verb = mode === 'archive' ? 'Archived' : 'Restored';
        if (aggregate.cancelledCount > 0) {
            const remaining = Math.max(0, eligibleFiles.length - aggregate.movedCount - aggregate.skippedCount - aggregate.errors.length);
            showNotice(
                aggregate.movedCount > 0
                    ? `${verb} ${aggregate.movedCount} ${aggregate.movedCount === 1 ? 'file' : 'files'}; cancelled with ${remaining} remaining`
                    : `Cancelled ${mode}`,
                { variant: 'warning' }
            );
        } else if (aggregate.movedCount > 0) {
            const label =
                aggregate.movedCount === 1 && eligibleFiles.length === 1
                    ? `"${eligibleFiles[0].name}"`
                    : `${aggregate.movedCount} ${aggregate.movedCount === 1 ? 'file' : 'files'}`;
            showNotice(`${verb} ${label}`);
        }
        if (aggregate.skippedCount > 0) {
            showNotice(`Skipped ${aggregate.skippedCount} ${aggregate.skippedCount === 1 ? 'file' : 'files'}`, { variant: 'warning' });
        }
        if (aggregate.errors.length > 0) {
            const firstError = getErrorMessage(aggregate.errors[0].error);
            showNotice(`Failed to ${mode} ${aggregate.errors.length} file(s): ${firstError}`, { variant: 'warning' });
        }
    }

    return aggregate;
}

export type ArchiveFolderOutcome = { status: 'moved'; data: MoveFolderResult } | { status: 'noop' } | { status: 'error'; error: unknown };

export interface ArchiveOrRestoreFolderParams {
    app: App;
    fileSystemOps: Pick<FileSystemOperations, 'moveFolderToTarget'>;
    folder: TFolder;
    mode: ArchiveMode;
    archiveRoot?: string;
}

export async function archiveOrRestoreFolder(params: ArchiveOrRestoreFolderParams): Promise<ArchiveFolderOutcome> {
    const { app, fileSystemOps, folder, mode, archiveRoot = DEFAULT_ARCHIVE_FOLDER } = params;
    const root = resolveExistingArchiveRoot(app, archiveRoot);

    if (folder.path === '/' || isArchiveRootPath(folder.path, root)) {
        return { status: 'noop' };
    }
    if (mode === 'archive' && isPathInArchive(folder.path, root)) {
        return { status: 'noop' };
    }
    if (mode === 'restore' && !isPathInArchive(folder.path, root)) {
        return { status: 'noop' };
    }

    const parentPath = folder.parent?.path ?? '';
    const targetParentPath =
        mode === 'archive' ? resolveArchiveTargetFolderPath(parentPath, root) : resolveRestoreTargetFolderPath(parentPath, root);
    const destinationPath = targetParentPath === '/' ? folder.name : `${targetParentPath}/${folder.name}`;

    try {
        const existingDestination = app.vault.getAbstractFileByPath(destinationPath);
        if (existingDestination) {
            const error = new Error(`Cannot ${mode} folder "${folder.name}" because "${destinationPath}" already exists.`);
            showNotice(error.message, { variant: 'warning' });
            return { status: 'error', error };
        }

        const targetParent = await ensureFolderExists(app, targetParentPath);
        const data = await fileSystemOps.moveFolderToTarget(folder, targetParent);
        const verb = mode === 'archive' ? 'Archived' : 'Restored';
        showNotice(`${verb} folder "${folder.name}" to ${data.newPath}`);
        return { status: 'moved', data };
    } catch (error) {
        showNotice(`Failed to ${mode} folder "${folder.name}": ${getErrorMessage(error)}`, { variant: 'warning' });
        return { status: 'error', error };
    }
}

export function collectMovedFolderSelectionUpdates(params: {
    app: App;
    selectedFilePaths: ReadonlySet<string>;
    oldFolderPath: string;
    newFolderPath: string;
    isFileInCurrentList: (file: TFile) => boolean;
}): MovedFileSelectionUpdate[] {
    const { app, selectedFilePaths, oldFolderPath, newFolderPath, isFileInCurrentList } = params;
    const oldPrefix = `${oldFolderPath}/`;
    const updates: MovedFileSelectionUpdate[] = [];

    for (const originalPath of selectedFilePaths) {
        if (!originalPath.startsWith(oldPrefix)) {
            continue;
        }
        const movedPath = `${newFolderPath}/${originalPath.slice(oldPrefix.length)}`;
        const movedFile = app.vault.getAbstractFileByPath(movedPath);
        if (!(movedFile instanceof TFile)) {
            continue;
        }
        updates.push({
            file: movedFile,
            originalPath,
            inCurrentList: isFileInCurrentList(movedFile)
        });
    }

    return updates;
}
