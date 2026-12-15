export {
  DEFAULT_IGNORED_DIRS,
  DEFAULT_MAX_FILES,
  GitignoreMatcher,
  MAX_FILE_BYTES,
  SUPPORTED_CONFIG_FILENAMES,
  SUPPORTED_SOURCE_EXTENSIONS,
  isBinaryBuffer,
  isDefaultIgnoredDirName,
  isSupportedConfigFile,
  isSupportedRepoFile,
  isSupportedSourceFile,
  parseGitignore,
  toPosixRelative,
  walkRepoFiles,
} from './fs_walker.js';
export type { WalkRepoOptions, WalkRepoResult } from './fs_walker.js';

export {
  DEFAULT_MAX_COMMITS,
  detectRepoName,
  getChangedFiles,
  isGitRepository,
  isResolvableRef,
  isShallowRepository,
  parseGitLogNumstat,
  readBlobsBatch,
  readGitHistory,
  readRepoFilesAtRef,
  validateGitRef,
} from './git_history.js';
export type {
  BlobBatchResult,
  ChangedFilesResult,
  GitHistoryResult,
  GitSnapshotResult,
} from './git_history.js';
