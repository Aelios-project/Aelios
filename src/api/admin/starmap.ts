import { ADMIN_ASSET_URLS } from "./assets.generated";
import { STARMAP_BODY, STARMAP_HEAD } from "./starmap/markup";

export const STARMAP_HTML = `${STARMAP_HEAD}
<link rel="stylesheet" href="${ADMIN_ASSET_URLS["starmap.css"]}">
</head>
${STARMAP_BODY}
<script type="module" src="${ADMIN_ASSET_URLS["starmap.js"]}"></script>
</body>
</html>`;
