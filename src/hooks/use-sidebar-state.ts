import {useEffect, useRef, useState} from 'react';
import {narrowScreenNow, useNarrowScreen} from './use-narrow-screen.ts';

/**
 * 侧边栏展开与收起状态管理：窄屏视口下自动收起（展开时以浮层形式显示），
 * 视口恢复为宽屏时按用户此前的宽屏偏好恢复；用户在宽屏下手动展开或收起时同步更新该偏好。
 */
export function useSidebarState() {
  // 初始宽窄屏判断与 useNarrowScreen 共用同一媒体查询断点。
  const [sidebarOpen, setSidebarOpen] = useState(() => !narrowScreenNow());
  // 记录用户在宽屏视口下的侧边栏展开偏好，窄屏自动收起时不修改该值。
  const sidebarWanted = useRef(sidebarOpen);
  const narrow = useNarrowScreen(() => {
    // 进入窄屏视口时自动收起侧边栏，保留宽屏偏好以便窗口变宽后恢复。
    setSidebarOpen(false);
  });

  useEffect(() => {
    // 视口从窄屏切换回宽屏时，按用户保存的宽屏偏好恢复侧边栏状态。
    if (!narrow) {
      setSidebarOpen(sidebarWanted.current);
    }
  }, [narrow]);

  function openSidebar() {
    sidebarWanted.current = true;
    setSidebarOpen(true);
  }

  function closeSidebar() {
    // 窄屏下侧边栏为临时浮层，关闭浮层不修改宽屏下的展开偏好。
    if (!narrow) {
      sidebarWanted.current = false;
    }
    setSidebarOpen(false);
  }

  return {narrow, sidebarOpen, openSidebar, closeSidebar};
}
