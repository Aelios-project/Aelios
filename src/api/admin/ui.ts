// Admin UI assembled from modular template slices under ./ui/.
import { ADMIN_ASSET_URLS } from "./assets.generated";
import { MEETING_CARD_ASSETS } from "./ui/components/meetingCard";
import { ADMIN_BODY_START, ADMIN_HEAD, ADMIN_OVERLAYS } from "./ui/shell";
import { ADMIN_TAB_COLLECTION, COLLECTION_VIEWER } from "./ui/tabs/collection";
import { ADMIN_TAB_DIARY } from "./ui/tabs/diary";
import { ADMIN_TAB_DREAM } from "./ui/tabs/dream";
import { ADMIN_TAB_HOME } from "./ui/tabs/home";
import { ADMIN_TAB_MEMORIES } from "./ui/tabs/memories";
import { ADMIN_TAB_REVIEW } from "./ui/tabs/review";
import { ADMIN_TAB_SETTINGS } from "./ui/tabs/settings";
import { ADMIN_TAB_TRANSFER } from "./ui/tabs/transfer";

export { ADMIN_APP_SCRIPT } from "./ui/appScript";
export { ADMIN_CUSTOM_CSS } from "./ui/styles";

export const ADMIN_HTML = [
  ADMIN_HEAD,
  `<link rel="stylesheet" href="${ADMIN_ASSET_URLS["admin.css"]}">`,
  MEETING_CARD_ASSETS,
  `<script defer src="${ADMIN_ASSET_URLS["admin-app.js"]}"></script>`,
  `<script defer src="${ADMIN_ASSET_URLS["alpine.min.js"]}"></script>`,
  "</head>",
  ADMIN_BODY_START,
  ADMIN_TAB_HOME,
  ADMIN_TAB_REVIEW,
  ADMIN_TAB_DIARY,
  ADMIN_TAB_MEMORIES,
  ADMIN_TAB_COLLECTION,
  ADMIN_TAB_DREAM,
  ADMIN_TAB_TRANSFER,
  ADMIN_TAB_SETTINGS,
  COLLECTION_VIEWER,
  ADMIN_OVERLAYS,
  "</body>\n</html>"
].join("\n");
