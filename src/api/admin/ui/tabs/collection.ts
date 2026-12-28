import { I, t } from "../helpers";

// 没有画面的文件，按种类画一张平涂的票面。右下角留给护邮条，左上是太阳，右上留给邮戳。
const art = (id: string, sky: string, hill: string, sun: string, body: string): string => `<symbol id="art-${id}" viewBox="0 0 78 100" preserveAspectRatio="xMidYMid slice">
      <rect width="78" height="100" fill="${sky}"/><circle cx="17" cy="17" r="6.5" fill="${sun}"/><path d="M0 66q20-11 40-2t38-5v41H0z" fill="${hill}"/>${body}<path d="M0 78q22-7 44 0t34-2v24H0z" fill="${sky}"/></symbol>`;

const STAMP_ART = [
  art("doc", "#3E5C78", "#33506B", "#E8D9AE", '<g transform="rotate(-7 39 42)"><path d="M24 20h22l9 9v35H24z" fill="#F4EFE0"/><path d="M46 20v9h9z" fill="#D8CFB4"/><path d="M30 36h19M30 42h19M30 48h19M30 54h12" stroke="#3E5C78" stroke-width="1.8"/></g>'),
  art("page", "#4E6D58", "#41604C", "#E9C98A", '<path d="M20 34 39 20l19 14v26H20z" fill="#F4EFE0"/><path d="M16 36 39 18l23 18" fill="none" stroke="#C4694A" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/><path d="M34 60V47a5 5 0 0 1 10 0v13z" fill="#C4694A"/>'),
  art("audio", "#A4583E", "#934C35", "#F0C9A0", '<g fill="none" stroke="#F4EFE0" stroke-width="2.4"><circle cx="39" cy="42" r="21"/><circle cx="39" cy="42" r="14.5" opacity=".75"/><circle cx="39" cy="42" r="8.5" opacity=".55"/></g><circle cx="39" cy="42" r="4" fill="#F0C46A"/>'),
  art("parcel", "#7B5B70", "#6B4D61", "#E9C98A", '<path d="M18 32h42v30H18z" fill="#D9B27C"/><path d="M18 32h42v8H18z" fill="#C79C62"/><path d="M36 32h6v30h-6z" fill="#F4EFE0"/><path d="M39 32c-9-12-16-3 0 0 16-3 9-12 0 0z" fill="none" stroke="#F4EFE0" stroke-width="2.4"/>'),
  art("picture", "#5A6E86", "#4B5F77", "#F0D9A0", '<path d="M18 24h42v36H18z" fill="#F4EFE0"/><path d="M22 28h34v24H22z" fill="#9DB4C4"/><path d="m22 52 11-13 8 9 6-6 9 10z" fill="#4E6D58"/><circle cx="48" cy="34" r="3" fill="#F0D9A0"/>'),
  art("film", "#4F4B78", "#423E69", "#E9C98A", '<path d="M16 26h46v34H16z" fill="#F4EFE0"/><path d="M23 26h32v34H23z" fill="#2F2C50"/><path d="M34 35v16l13-8z" fill="#F0C46A"/><path d="M19.500 29v30M58.500 29v30" stroke="#4F4B78" stroke-width="3" stroke-dasharray="3.400 3.200"/>')
].join("\n    ");

const DEFS = `<svg width="0" height="0" class="absolute" aria-hidden="true"><defs>
    <path id="pm-ring" d="M32 56.2a24.2 24.2 0 1 1 .1 0"/>
    <g id="pm"><circle cx="32" cy="32" r="29.5"/><circle cx="32" cy="32" r="21"/><path d="M61 20q6-5 12 0t12 0 12 0M62 28q6-5 12 0t12 0 12 0M62 36q6-5 12 0t12 0 12 0M61 44q6-5 12 0t12 0 12 0"/><text class="pm-r"><textPath href="#pm-ring" startOffset="26%">AELIOS POST</textPath></text><path d="M32 51.800l1 2.600 2.600 1-2.600 1-1 2.600-1-2.600-2.600-1 2.600-1z" fill="currentColor" stroke="none"/></g>
    ${STAMP_ART}</defs></svg>`;

const mark = (item: string): string => `<span class="st-cancel"><svg class="st-mark" :class="(!${item}.thumb || ${item}.pale) ? 'pale' : ''" :style="markStyle(${item})" viewBox="0 0 100 64" aria-hidden="true"><use href="#pm"/><text class="pm-t" x="32" y="30" x-text="${item}.item_date.slice(0, 4)"></text><text class="pm-t" x="32" y="40.5" x-text="${item}.item_date.slice(5).replace('-', '·')"></text></svg></span>`;
const face = (item: string): string => `<svg viewBox="0 0 78 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><use :href="stampArt(${item})"/><text class="st-doc-t" x="7" y="93" :font-size="stampExt(${item}).length < 4 ? 15 : 12.5" x-text="stampExt(${item})"></text></svg>`;

export const ADMIN_TAB_COLLECTION = `      <!-- ===== 收藏：邮票册 ===== -->
      <section x-show="savedApiKey.trim() && page === 'collection'" class="page" @dragover.prevent @drop.prevent="addToCollection($event.dataTransfer.files)">
        ${DEFS}
        <header class="page-head">
          <h1 class="h1">${t("收藏", "Collection")}</h1>
          <input type="file" multiple x-ref="collectionFiles" class="sr-only" tabindex="-1" aria-hidden="true" @change="addToCollection($event.target.files); $event.target.value = ''">
          <button type="button" x-show="collection.storage" @click="$refs.collectionFiles.click()" :disabled="Boolean(collectionUp)" class="btn btn-primary">${I.plus}${t("添加", "Add")}</button>
        </header>

        <template x-if="collectionUp">
          <div class="panel panel-pad album-up" role="status">
            <div class="flex items-center justify-between gap-3 text-[13px]"><span class="min-w-0 truncate" x-text="collectionUp.name"></span><span class="muted flex-none" x-text="(collectionUp.total > 1 ? collectionUp.at + ' / ' + collectionUp.total + ' · ' : '') + Math.round(collectionUp.part * 100) + '%'"></span></div>
            <div class="bar"><div :style="'width:' + Math.round(collectionUp.part * 100) + '%'"></div></div>
          </div>
        </template>

        <template x-if="collection.storage === false">
          <div class="panel note grid gap-2">
            <p class="font-semibold" style="color: var(--t1)">${t("开通文件存储后即可使用收藏", "Turn on file storage to use the collection")}</p>
            <p>${t("收藏的文件存放在你自己的 Cloudflare R2，每月 10 GB 以内免费。", "Collected files are kept in your own Cloudflare R2, free up to 10 GB a month.")}</p>
            <ol class="grid list-decimal gap-1 pl-5">
              <li>${t("在 Cloudflare 控制台开通 R2，新建一个存储桶，例如 aelios-collection。", "In the Cloudflare dashboard, enable R2 and create a bucket, for example aelios-collection.")}</li>
              <li>${t("打开 Aelios 的 Worker，进入「设置 → 绑定」，添加「R2 存储桶」。", "Open the Aelios Worker, go to Settings → Bindings and add an R2 bucket.")}</li>
              <li>${t("变量名称填写 COLLECTION，选择刚建的存储桶，保存并部署。", "Use COLLECTION as the variable name, choose the bucket, then save and deploy.")}</li>
            </ol>
          </div>
        </template>

        <template x-if="collection.loaded && (collection.storage || collection.items.length)">
          <div class="album">
            <template x-if="!collection.items.length">
              <div class="album-page">
                <div class="album-year"><b x-text="new Date().getFullYear()"></b></div>
                <div class="album-strips"><div class="st-empty"><button type="button" @click="$refs.collectionFiles.click()" :disabled="Boolean(collectionUp)" :aria-label="L('添加', 'Add')">${I.plus}</button><span>${t("暂无收藏", "Nothing here yet")}</span></div></div>
              </div>
            </template>
            <template x-for="group in collectionYears()" :key="group.year">
              <div class="album-page">
                <div class="album-year"><b x-text="group.year"></b></div>
                <div class="album-strips">
                  <template x-for="item in group.items" :key="item.id">
                    <button type="button" class="st-slot" @click="openStamp(item)" :title="item.note || item.name" :aria-label="(item.note || item.name) + '，' + item.item_date">
                      <span class="stamp" :style="stampStyle(item)">
                        <span class="st-pic">
                          <template x-if="item.thumb"><img :src="item.thumb" alt="" @load="stampInk(item, $event.target)"></template>
                          <template x-if="!item.thumb">${face("item")}</template>
                          <template x-if="item.thumb && stampKind(item) === 'video'"><span class="st-play">${I.play}</span></template>
                        </span>
                        ${mark("item")}
                      </span>
                    </button>
                  </template>
                </div>
              </div>
            </template>
          </div>
        </template>
        <button type="button" x-show="collection.next !== null" @click="loadCollection(true)" :disabled="collection.loading" class="btn self-center" x-text="collection.loading ? L('正在加载…', 'Loading…') : L('加载更多', 'Load more')"></button>
      </section>
`;

// 抽出来看的那一枚。放在页面外层，不困在毛玻璃卡片里。
export const COLLECTION_VIEWER = `  <template x-if="stampView">
    <div class="st-view" role="dialog" aria-modal="true" :aria-label="stampItem().name" @keydown.escape.window="closeStamp()" @popstate.window="leaveStamp()" @click.self="closeStamp()">
      <div class="st-bar">
        <button type="button" class="icon-btn" @click="flipStamp()" :aria-label="stampView.back ? L('翻到正面', 'Show the front') : L('翻到背面', 'Show the back')" :title="stampView.back ? L('翻到正面', 'Show the front') : L('翻到背面', 'Show the back')">${I.flip}</button>
        <a class="icon-btn" :href="stampView.url ? stampView.url + '&download=1' : null" :aria-disabled="!stampView.url" download :aria-label="L('下载', 'Download')" :title="L('下载', 'Download') + ' · ' + fileSize(stampItem().size)">${I.download}</a>
        <button type="button" class="icon-btn" @click="removeStamp()" :aria-label="L('删除', 'Delete')" :title="L('删除', 'Delete')">${I.trash}</button>
        <button type="button" class="icon-btn" @click="closeStamp()" :aria-label="L('关闭', 'Close')" :title="L('关闭', 'Close')">${I.x}</button>
      </div>
      <div class="st-stage" @click.self="closeStamp()">
        <template x-if="!stampView.back">
          <div class="stamp big" :class="stampView.turning ? 'is-turning' : ''" :style="'--r:' + stampRatio(stampItem(), stampView.ratio).toFixed(3)">
            <span class="st-pic">
              <template x-if="stampKind(stampItem()) === 'image' && (stampSrc() || stampItem().thumb)"><a class="st-zoom" :href="stampSrc() || null" target="_blank" rel="noopener noreferrer" :title="L('查看原图', 'Open the original')"><img :src="stampSrc() || stampItem().thumb" :alt="stampItem().name" @load="if (!stampItem().thumb) stampView.ratio = $el.naturalWidth / $el.naturalHeight" @error="stampView.broken = true; stampView.ratio = 0"></a></template>
              <template x-if="stampKind(stampItem()) === 'video' && stampSrc()"><video :src="stampSrc()" :poster="stampItem().thumb || ''" @error="if ($el.error && $el.error.code > 2) stampView.broken = true" controls playsinline preload="metadata"></video></template>
              <template x-if="stampKind(stampItem()) === 'video' && !stampSrc() && stampItem().thumb"><img :src="stampItem().thumb" :alt="stampItem().name"></template>
              <template x-if="!stampItem().thumb && !(/^(image|video)$/.test(stampKind(stampItem())) && stampSrc())">${face("stampItem()")}</template>
              <template x-if="stampKind(stampItem()) === 'audio' && stampSrc()"><audio :src="stampSrc()" controls preload="metadata"></audio></template>
            </span>
            <template x-if="stampKind(stampItem()) !== 'video'">${mark("stampItem()")}</template>
            <span class="st-foot"><span>AELIOS</span><span x-text="'№ ' + String(stampItem().serial).padStart(3, '0')"></span></span>
          </div>
        </template>
        <template x-if="stampView.back">
          <form class="stamp big is-back" :class="stampView.turning ? 'is-turning' : ''" @submit.prevent="flipStamp()">
            <div class="st-back">
              <textarea x-model="stampView.note" maxlength="2000" :placeholder="L('写点什么', 'Write something')" :aria-label="L('背面的文字', 'Text on the back')"></textarea>
              <div class="st-date"><input type="date" x-model="stampView.date" required :aria-label="L('日期', 'Date')"><button type="submit" class="btn btn-primary btn-sm" x-text="L('保存', 'Save')"></button></div>
            </div>
          </form>
        </template>
      </div>
      <div class="st-cap" @click.self="closeStamp()"><template x-if="!stampView.back"><div><p x-text="stampItem().note || stampItem().name"></p><time x-text="stampItem().item_date.replaceAll('-', '.')"></time></div></template></div>
    </div>
  </template>
`;
