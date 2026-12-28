// 收藏那一页的样子。邮票的齿孔是背景画的 (一排圆孔加一块实心)，没有用滤镜和混合模式：几十枚一起滚动时手机吃不消。
export const COLLECTION_CSS = `
  /* ===== 收藏：一本插票册。每样东西是一枚带齿孔的邮票，下沿插在透明护邮条里 ===== */
  .album { --h: 134px; --gap: 20px; --card: #0B1024; --edge: rgba(214,188,126,.3); --ink: #D9C48E; --glass: rgba(214,222,255,.13); --glint: rgba(255,255,255,.32);
    border-radius: 12px; padding: 8px; background: linear-gradient(180deg, #1B2147, #10142F); box-shadow: 0 24px 60px rgba(2,5,18,.55), inset 0 1px 0 rgba(255,255,255,.1); }
  :root[data-theme="light"] .album { --card: linear-gradient(180deg, #EDDFE9, #DAD6EF 45%, #D2D9F3); --edge: rgba(109,92,210,.28); --ink: #6555A8; --glass: rgba(255,255,255,.32); --glint: #FFF; background: rgba(255,255,255,.66); box-shadow: 0 20px 44px rgba(88,76,160,.18), inset 0 0 0 1px rgba(109,92,210,.18); }
  .album-page { position: relative; padding: 16px 13px 24px; border-radius: 5px; background: var(--card); }
  .album-page::before { content: ""; position: absolute; inset: 6px; border: 1px solid var(--edge); outline: 1px solid var(--edge); outline-offset: -4px; border-radius: 2px; pointer-events: none; }
  .album-year { display: flex; align-items: center; justify-content: center; gap: 10px; margin: 8px 0 16px; font-family: "Songti SC","Noto Serif SC", Georgia, serif; font-size: 21px; letter-spacing: .2em; color: var(--ink); }
  .album-year b { font-weight: 500; margin-right: -.2em; padding: 0 4px; }
  .album-year::before, .album-year::after { content: ""; width: 14px; height: 14px; background: var(--ink); opacity: .75; clip-path: polygon(50% 0, 58% 42%, 100% 50%, 58% 58%, 50% 100%, 42% 58%, 0 50%, 42% 42%); }
  .album-strips { position: relative; display: flex; flex-wrap: wrap; column-gap: 11px; row-gap: var(--gap); padding: 0 5px; }
  .album-strips::after { content: ""; position: absolute; inset: 0 0 -9px 0; pointer-events: none; z-index: 3;
    background: repeating-linear-gradient(180deg, transparent 0 calc(var(--h) - 23px), var(--glint) calc(var(--h) - 23px) calc(var(--h) - 22px), var(--glass) calc(var(--h) - 22px) calc(var(--h) + 7px), var(--edge) calc(var(--h) + 7px) calc(var(--h) + 8px), transparent calc(var(--h) + 8px) calc(var(--h) + var(--gap))); }
  .st-slot { display: flex; align-items: flex-end; height: var(--h); max-width: 100%; position: relative; z-index: 0; }
  .stamp { --paper: #FFFDF7; --p: 5px; --k: 1; --w: calc((var(--sh) * var(--k) - 3.2 * var(--p)) * var(--r) + 3.2 * var(--p)); position: relative; display: block; width: var(--w); max-width: 100%; padding: calc(1.6 * var(--p)); transform: rotate(var(--tilt, 0deg)); transform-origin: 50% 100%; transition: transform .24s cubic-bezier(.3,1.5,.5,1); }
  .stamp::after { content: ""; position: absolute; inset: 0; z-index: -1; background: radial-gradient(calc(var(--p) * .52), transparent 96%, var(--paper)) round calc(var(--p) * -.75) calc(var(--p) * -.75) / calc(var(--p) * 1.5) calc(var(--p) * 1.5), linear-gradient(var(--paper) 0 0) no-repeat 50% / calc(100% - var(--p) * 1.5) calc(100% - var(--p) * 1.5); }
  @media (hover: hover) { .st-slot:hover .stamp { transform: translateY(-12px) rotate(0deg); } }
  .st-slot:active .stamp, .st-slot:focus-visible .stamp { transform: translateY(-12px) rotate(0deg); }
  .stamp::before { content: ""; position: absolute; inset: calc(var(--p) * .9); z-index: -2; box-shadow: 0 1px 5px 2px rgba(20,16,40,.4), 0 8px 12px 0 rgba(20,16,40,.28); }
  .st-pic { position: relative; display: block; overflow: hidden; aspect-ratio: var(--r); width: 100%; background: #E9E6DC; }
  .st-pic img, .st-pic > svg { width: 100%; height: 100%; object-fit: cover; display: block; }
  .st-cancel { position: absolute; inset: 3px; overflow: hidden; pointer-events: none; }
  .st-mark { position: absolute; right: -20px; top: -13px; width: 76px; transform: rotate(var(--a)); color: #1B2140; opacity: .8; fill: none; stroke: currentColor; stroke-width: 1.4; }
  .st-mark.pale { color: #F4F0E2; opacity: .72; }
  .pm-t { fill: currentColor; stroke: none; font-family: ui-monospace, Menlo, Consolas, monospace; font-weight: 700; font-size: 9px; text-anchor: middle; }
  .pm-r { fill: currentColor; stroke: none; font-family: ui-monospace, Menlo, Consolas, monospace; font-weight: 700; font-size: 6.2px; letter-spacing: 1.15px; }
  .st-doc-t { font-family: Georgia, "Noto Serif SC",  serif; font-weight: 700; fill: #FBF9F3; letter-spacing: .5px; }
  .st-view { position: fixed; inset: 0; z-index: 70; display: grid; grid-template-rows: auto 1fr auto; background: rgba(6,8,22,.95); color: #EEF0FF; }
  .st-bar { display: flex; justify-content: flex-end; gap: 4px; padding: max(12px, env(safe-area-inset-top)) 12px 0; } .st-bar .icon-btn { width: 44px; height: 44px; color: #D8DBF5; }
  .st-stage { display: grid; place-items: center; min-height: 0; padding: 8px 14px; perspective: 1400px; }
  .stamp.big { --p: 10px; z-index: 0; width: min(100%, calc(60dvh * var(--r)), 760px); padding-bottom: 30px; transform: none; }
  .stamp.big::before { box-shadow: 0 22px 44px 6px rgba(0,0,0,.6); } .stamp.big .st-cancel { inset: 7px; } .stamp.big .st-mark { width: 148px; right: -26px; top: -20px; }
  .st-foot { position: absolute; left: 17px; right: 17px; bottom: 11px; display: flex; justify-content: space-between; align-items: baseline; font: 600 10.5px/1 Georgia, "Noto Serif SC", serif; letter-spacing: .16em; color: #6B6450; }
  .st-cap { padding: 6px 22px max(34px, env(safe-area-inset-bottom)); text-align: center; font-size: 16px; line-height: 1.7; font-family: "Songti SC","Noto Serif SC", Georgia, serif; } .st-cap time { display: block; margin-top: 2px; font-size: 12.5px; letter-spacing: .12em; color: #D9C48E; }
  .st-back { display: flex; flex-direction: column; gap: 10px; min-height: 210px; width: 100%; padding: 18px 16px 12px; text-align: left; color: #3B3A34; background: #F3EFE2 radial-gradient(circle at 20% 30%, rgba(160,140,90,.10), transparent 40%), radial-gradient(circle at 80% 75%, rgba(160,140,90,.12), transparent 45%); }
  .st-back textarea { flex: 1; width: 100%; resize: none; border: 0; outline: 0; font: 16px/32px "Kaiti SC", STKaiti, KaiTi, "Songti SC", "Noto Serif SC",  serif; color: #2E3350; background: repeating-linear-gradient(180deg, transparent 0 31px, rgba(90,80,50,.22) 31px 32px); }
  .st-back .st-date { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: #6B6450; }
  @media (min-width: 700px) { .album { --h: 178px; --gap: 28px; padding: 12px; } .album-page { padding: 24px 24px 36px; } .album-strips { column-gap: 18px; } .stamp { --p: 6px; } .st-slot .stamp { --k: 1.34; } .st-mark { width: 100px; right: -24px; top: -16px; } .album-year { font-size: 25px; } }
  .st-empty { display: flex; align-items: flex-end; gap: 16px; height: var(--h); color: var(--ink); }
  .st-empty button { display: grid; place-items: center; width: 92px; height: 118px; margin-bottom: 2px; border: 1.5px dashed var(--edge); border-radius: 3px; color: inherit; }
  .st-empty span { padding-bottom: 34px; font-size: 14px; }
  .st-play { position: absolute; left: 0; right: 0; top: 0; bottom: 0; margin: auto; width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center; color: #FFFDF7; background: rgba(20, 22, 44, .62); }
  .album-up { display: grid; gap: 8px; }
  .st-stage .stamp.big { transition: transform .17s ease-in; animation: st-lift .28s cubic-bezier(.2,.9,.3,1.1); }
  .st-stage .stamp.big.is-turning { transform: rotateY(90deg); }
  @keyframes st-lift { from { opacity: 0; transform: translateY(46px) scale(.82) rotate(-3deg); } }
  .st-pic video { display: block; width: 100%; height: 100%; object-fit: contain; background: #0B0D1C; }
  .st-pic audio { position: absolute; left: 6%; right: 6%; bottom: 26%; width: 88%; }
  .st-zoom { display: block; width: 100%; height: 100%; cursor: zoom-in; }
  .st-back input[type="date"] { min-width: 0; border: 0; outline: 0; background: transparent; color: inherit; color-scheme: light; font: inherit; }
  .stamp.big.is-back { width: min(100%, 520px); padding-bottom: 16px; }
  .st-cap { min-height: 104px; }
  .st-cap p { max-height: 5.2em; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
`;
