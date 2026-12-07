export function chatFrameClass(narrow: boolean, sidebarOpen: boolean): string {
  if (narrow) {
    return 'relative grid h-full grid-cols-1';
  }
  if (sidebarOpen) {
    // 桌面端展开侧边栏时按断点阶梯调整侧边栏列宽，随视口变宽逐步增大。
    return 'relative grid h-full grid-cols-[15rem_minmax(0,1fr)] md:grid-cols-[16rem_minmax(0,1fr)] lg:grid-cols-[17rem_minmax(0,1fr)] xl:grid-cols-[19rem_minmax(0,1fr)] 2xl:grid-cols-[21rem_minmax(0,1fr)] transition-[grid-template-columns] duration-200 ease-out';
  }
  return 'relative grid h-full grid-cols-[0_minmax(0,1fr)] transition-[grid-template-columns] duration-200 ease-out';
}
