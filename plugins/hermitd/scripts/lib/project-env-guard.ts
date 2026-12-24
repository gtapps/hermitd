// Imported first by the host entry points Bun starts from the project folder, so a blocked name in
// the project's `.env` is gone before any other module or child process reads the environment.
import { dropBlockedProjectEnv } from './project-env';

dropBlockedProjectEnv(process.env, process.cwd());
