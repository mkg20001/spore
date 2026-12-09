import { RefObject, useLayoutEffect, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

/**
 * Virtualizes the rows of a <table> inside a scroll container: render only `rows`, and put
 * spacer <tr>s of `padTop` / `padBottom` px around them so the scrollbar keeps its full size.
 * Attach `measureRef` + `data-index` to each row so variable row heights are measured.
 *
 * `bodyRef` is needed when the table doesn't start at the top of the scroll container
 * (e.g. two stacked tables in one scroll area); its offset becomes the scroll margin.
 */
export function useVirtualRows(
  count: number,
  scrollRef: RefObject<HTMLElement | null>,
  estimateSize: number,
  bodyRef?: RefObject<HTMLElement | null>,
) {
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const body = bodyRef?.current;
    if (!scroll || !body) return;
    const margin = body.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (margin !== scrollMargin) setScrollMargin(margin);
  });

  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimateSize,
    overscan: 20,
    scrollMargin,
  });
  const rows = virtualizer.getVirtualItems();
  const padTop = rows.length ? rows[0].start - scrollMargin : 0;
  const padBottom = rows.length ? virtualizer.getTotalSize() - (rows[rows.length - 1].end - scrollMargin) : 0;
  return { rows, padTop, padBottom, measureRef: virtualizer.measureElement };
}
