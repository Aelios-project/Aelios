import { chatParseBrowserScript } from "../../../memory/transfer/chatParse";
import { zipBrowserScript } from "../../../memory/transfer/zip";
import { ADMIN_SCRIPT_BACKUP } from "./scripts/backup";
import { ADMIN_SCRIPT_COLLECTION } from "./scripts/collection";
import { ADMIN_SCRIPT_DEPLOYMENT_UPDATE } from "./scripts/deploymentUpdate";
import { ADMIN_SCRIPT_DREAM } from "./scripts/dream";
import { ADMIN_SCRIPT_DREAM_PROGRESS } from "./scripts/dreamProgress";
import { ADMIN_SCRIPT_MEMORIES } from "./scripts/memories";
import { ADMIN_SCRIPT_ROLLING } from "./scripts/rolling";
import { ADMIN_SCRIPT_SETTINGS } from "./scripts/settings";
import { ADMIN_SCRIPT_STATE } from "./scripts/state";
import { ADMIN_SCRIPT_TRANSFER } from "./scripts/transfer";

export const ADMIN_APP_SCRIPT = [
  chatParseBrowserScript(),
  zipBrowserScript(),
  ADMIN_SCRIPT_STATE,
  ADMIN_SCRIPT_DEPLOYMENT_UPDATE,
  ADMIN_SCRIPT_SETTINGS,
  ADMIN_SCRIPT_MEMORIES,
  ADMIN_SCRIPT_COLLECTION,
  ADMIN_SCRIPT_DREAM,
  ADMIN_SCRIPT_DREAM_PROGRESS,
  ADMIN_SCRIPT_ROLLING,
  ADMIN_SCRIPT_BACKUP,
  ADMIN_SCRIPT_TRANSFER
].join("\n");
