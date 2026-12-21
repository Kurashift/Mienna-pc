; Mienna 自定义 NSIS 安装程序钩子（MUI2）
; 在 Tauri 默认页面定义之前加载，负责布局美化、中文欢迎/完成页与丝滑跳转。

; 顶部横幅居右显示，避免与左侧标题文字重叠，且 1:1 保持位图清晰度不拉伸
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP_NOSTRETCH
!define MUI_WELCOMEFINISHPAGE_BITMAP_NOSTRETCH

; 中途取消安装时弹出防误触确认框
!define MUI_ABORTWARNING

; 欢迎页自定义标题与说明文案（双语由 SimpChinese.nsh / English.nsh 提供）
!define MUI_WELCOMEPAGE_TITLE "$(miennaWelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(miennaWelcomeText)"

; 完成页自定义：安装结束后自动进入完成页（无需在安装日志页额外点一次“下一步”）
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_NOAUTOCLOSE
  !define MUI_FINISHPAGE_TITLE "$(miennaFinishTitle)"
  !define MUI_FINISHPAGE_TEXT "$(miennaFinishText)"
!macroend
