// Return the same [x, y, width, height, preview] tuples as WorkspaceLayout.
export function slots(previews, box, scale) {
    const count = previews.length;
    if (!count)
        return [];

    const width = box.get_width();
    const height = box.get_height();
    const landscape = width >= height;
    const columns = landscape
        ? ((count === 7 || count === 8 || count > 9) ? 4 : 3)
        : (count > 8 ? 3 : 2);
    const rows = Math.ceil(count / columns);
    const cellWidth = width / columns;
    const cellHeight = height / rows;
    // Reserve space for the native close target, icon, hover expansion and title.
    const availableWidth = Math.max(1, cellWidth - Math.min(64 * scale, cellWidth * 0.36));
    const availableHeight = Math.max(1, cellHeight - Math.min(84 * scale, cellHeight * 0.56));
    return previews.map((preview, index) => {
        const row = Math.floor(index / columns);
        // 按当前行实际卡片数居中，末行不足一排时也保持相同列距。
        const rowCount = Math.min(columns, count - row * columns);
        const cx = box.x1 + width / 2 + (index % columns - (rowCount - 1) / 2) * cellWidth;
        const cy = box.y1 + (row + 0.5) * cellHeight;
        const {width: w, height: h} = preview.boundingBox;
        if (!(w > 0 && h > 0))
            return [cx, cy, 0, 0, preview];
        const ratio = Math.min(availableWidth / w, availableHeight / h, 1,
            cellWidth * 0.85 / h);
        const dw = w * ratio;
        const dh = h * ratio;
        return [cx - dw / 2, cy - dh / 2, dw, dh, preview];
    });
}
