import {useEffect, useRef, useState} from 'react';

/** 窄屏断点的媒体查询字符串，供初始视口判断与窗口尺寸变化监听统一复用。 */
export const narrowQuery = '(max-width: 767px)';

/** 判断当前视口是否处于窄屏断点范围内，与 useNarrowScreen 共用同一媒体查询条件。 */
export function narrowScreenNow(): boolean {
  return window.matchMedia(narrowQuery).matches;
}

export function useNarrowScreen(onEnterNarrow: () => void): boolean {
  const [narrow, setNarrow] = useState(narrowScreenNow);
  const onEnterNarrowRef = useRef(onEnterNarrow);

  useEffect(() => {
    const media = window.matchMedia(narrowQuery);
    function onChange() {
      setNarrow(media.matches);
      if (media.matches) {
        onEnterNarrowRef.current();
      }
    }
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  return narrow;
}
