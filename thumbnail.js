(() => {
  const creator = document.getElementById('thumbnailCreator');
  const canvas = document.getElementById('thumbnailCanvas');
  const ctx = canvas.getContext('2d');
  const items = [];
  let selected = null;
  let dragging = null;
  let background = '#261725';
  const textInput = document.getElementById('thumbnailTextInput');
  const fontSizeInput = document.getElementById('thumbnailFontSize');
  const textColorInput = document.getElementById('thumbnailTextColor');
  const fontFamilyInput = document.getElementById('thumbnailFontFamily');
  const imageWidthInput = document.getElementById('thumbnailImageWidth');
  const imageHeightInput = document.getElementById('thumbnailImageHeight');
  const skewXInput = document.getElementById('thumbnailSkewX');
  const skewYInput = document.getElementById('thumbnailSkewY');
  const effectInput = document.getElementById('thumbnailImageEffect');
  const effectStrengthInput = document.getElementById('thumbnailEffectStrength');
  const deleteButton = document.getElementById('deleteThumbnailItemBtn');

  function fontSpec(item) {
    return '800 ' + item.size + 'px "' + item.font + '", sans-serif';
  }

  function itemBounds(item) {
    if (item.type === 'text') {
      ctx.font = fontSpec(item);
      const width = Math.max(60, ctx.measureText(item.text || ' ').width) + 24;
      return { x: item.x - width / 2, y: item.y - item.size * .72, width, height: item.size * 1.35 };
    }
    const sx = Math.tan((item.skewX || 0) * Math.PI / 180);
    const sy = Math.tan((item.skewY || 0) * Math.PI / 180);
    const corners = [[-item.width/2,-item.height/2],[item.width/2,-item.height/2],[-item.width/2,item.height/2],[item.width/2,item.height/2]]
      .map(([x,y]) => [item.x + x + sx*y, item.y + sy*x + y]);
    const xs = corners.map(point => point[0]);
    const ys = corners.map(point => point[1]);
    const left = Math.min(...xs), top = Math.min(...ys);
    return { x:left, y:top, width:Math.max(...xs)-left, height:Math.max(...ys)-top };
  }

  function makeEffectCanvas(item) {
    const amount = Math.max(0, Math.min(100, item.strength ?? 50));
    const key = item.effect + ':' + amount;
    if (item.effectCache?.key === key) return item.effectCache.canvas;
    const source = item.image;
    const output = document.createElement('canvas');
    output.width = source.width;
    output.height = source.height;
    const effectCtx = output.getContext('2d', { willReadFrequently: item.effect === 'bulge' || item.effect === 'swirl' });

    if (item.effect === 'hue') {
      effectCtx.filter = 'hue-rotate(' + amount * 3.6 + 'deg) saturate(' + (1 + amount / 100 * .9) + ')';
      effectCtx.drawImage(source, 0, 0);
      effectCtx.filter = 'none';
    } else if (item.effect === 'wavy') {
      const amplitude = amount / 100 * output.width * .16;
      const band = Math.max(2, Math.round(output.height / 180));
      for (let y = 0; y < output.height; y += band) {
        const height = Math.min(band, output.height - y);
        const shift = Math.sin(y / output.height * Math.PI * 12) * amplitude;
        effectCtx.drawImage(source, 0, y, output.width, height, shift, y, output.width, height);
      }
    } else if (item.effect === 'glitch') {
      effectCtx.drawImage(source, 0, 0);
      const slices = 5 + Math.round(amount / 8);
      const band = Math.max(2, Math.round(output.height / slices));
      for (let i = 0; i < slices; i++) {
        const y = Math.min(output.height - 1, i * band + Math.round(Math.sin(i * 12.31) * band * .3));
        const height = Math.min(band * .55, output.height - y);
        const offset = Math.sin(i * 19.7) * amount / 100 * output.width * .11;
        effectCtx.drawImage(source, 0, y, output.width, height, offset, y, output.width, height);
      }
      effectCtx.save();
      effectCtx.globalCompositeOperation = 'screen';
      effectCtx.globalAlpha = amount / 100 * .27;
      effectCtx.filter = 'hue-rotate(145deg)';
      effectCtx.drawImage(source, amount / 100 * 12, 0);
      effectCtx.filter = 'hue-rotate(-115deg)';
      effectCtx.drawImage(source, -amount / 100 * 12, 0);
      effectCtx.restore();
    } else if (item.effect === 'bulge' || item.effect === 'swirl') {
      effectCtx.drawImage(source, 0, 0);
      const input = effectCtx.getImageData(0, 0, output.width, output.height);
      const outputPixels = effectCtx.createImageData(output.width, output.height);
      const src = input.data, dst = outputPixels.data;
      const cx = (output.width - 1) / 2, cy = (output.height - 1) / 2;
      const radius = Math.max(1, Math.min(output.width, output.height) / 2);
      const strength = amount / 100;
      for (let y = 0; y < output.height; y++) {
        for (let x = 0; x < output.width; x++) {
          const dx = (x - cx) / radius, dy = (y - cy) / radius;
          const r = Math.sqrt(dx * dx + dy * dy);
          let sx = x, sy = y;
          if (r < 1) {
            if (item.effect === 'bulge') {
              const mapped = r * (1 - strength * .42 * (1 - r) * (1 - r));
              const factor = r ? mapped / r : 0;
              sx = cx + dx * factor * radius;
              sy = cy + dy * factor * radius;
            } else {
              const angle = strength * 3.2 * (1 - r) * (1 - r);
              const cos = Math.cos(angle), sin = Math.sin(angle);
              sx = cx + (dx * cos - dy * sin) * radius;
              sy = cy + (dx * sin + dy * cos) * radius;
            }
          }
          const sourceIndex = (Math.max(0, Math.min(output.height - 1, Math.round(sy))) * output.width + Math.max(0, Math.min(output.width - 1, Math.round(sx)))) * 4;
          const destIndex = (y * output.width + x) * 4;
          dst[destIndex] = src[sourceIndex];
          dst[destIndex + 1] = src[sourceIndex + 1];
          dst[destIndex + 2] = src[sourceIndex + 2];
          dst[destIndex + 3] = src[sourceIndex + 3];
        }
      }
      effectCtx.putImageData(outputPixels, 0, 0);
    } else {
      effectCtx.drawImage(source, 0, 0);
    }
    item.effectCache = { key, canvas: output };
    return output;
  }

  function render(showSelection = true) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const item of items) {
      if (item.type === 'image') {
        const image = item.effect === 'none' ? item.image : makeEffectCanvas(item);
        ctx.save();
        ctx.translate(item.x, item.y);
        ctx.transform(1, Math.tan((item.skewY || 0) * Math.PI / 180), Math.tan((item.skewX || 0) * Math.PI / 180), 1, 0, 0);
        ctx.drawImage(image, -item.width/2, -item.height/2, item.width, item.height);
        ctx.restore();
      } else {
        ctx.save();
        ctx.font = fontSpec(item);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(5, item.size * .11);
        ctx.strokeStyle = 'rgba(17, 10, 16, .88)';
        ctx.fillStyle = item.color;
        ctx.shadowColor = 'rgba(0,0,0,.65)';
        ctx.shadowBlur = item.size * .12;
        ctx.strokeText(item.text, item.x, item.y, 1160);
        ctx.fillText(item.text, item.x, item.y, 1160);
        ctx.restore();
      }
      if (showSelection && item === selected) {
        const bounds = itemBounds(item);
        ctx.save();
        ctx.setLineDash([10, 7]);
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ffc078';
        ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
        ctx.restore();
      }
    }
  }

  function setImageControlsDisabled(disabled) {
    [imageWidthInput,imageHeightInput,skewXInput,skewYInput,effectInput,effectStrengthInput].forEach(input => { input.disabled = disabled; });
  }

  function syncControls() {
    const isText = selected?.type === 'text';
    const isImage = selected?.type === 'image';
    textInput.disabled = !isText;
    fontSizeInput.disabled = !isText;
    textColorInput.disabled = !isText;
    fontFamilyInput.disabled = !isText;
    setImageControlsDisabled(!isImage);
    deleteButton.disabled = !selected;
    textInput.value = isText ? selected.text : '';
    if (isText) {
      fontSizeInput.value = selected.size;
      textColorInput.value = selected.color;
      fontFamilyInput.value = selected.font;
    }
    if (isImage) {
      imageWidthInput.value = Math.round(selected.width);
      imageHeightInput.value = Math.round(selected.height);
      skewXInput.value = selected.skewX;
      skewYInput.value = selected.skewY;
      document.getElementById('thumbnailSkewXValue').value = selected.skewX + '°';
      document.getElementById('thumbnailSkewYValue').value = selected.skewY + '°';
      effectInput.value = selected.effect;
      effectStrengthInput.value = selected.strength;
      document.getElementById('thumbnailEffectStrengthValue').value = selected.strength + '%';
    }
    canvas.style.cursor = selected ? 'grab' : 'default';
  }

  function openCreator() {
    creator.classList.add('is-open');
    creator.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    render();
  }
  function closeCreator() {
    creator.classList.remove('is-open');
    creator.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }
  function refreshEffect() {
    if (selected) selected.effectCache = null;
    render();
  }

  document.getElementById('openThumbnailBtn').addEventListener('click', openCreator);
  document.getElementById('closeThumbnailBtn').addEventListener('click', closeCreator);
  document.getElementById('addThumbnailTextBtn').addEventListener('click', () => {
    selected = { type:'text', text:'YOUR TEXT', x:640, y:360, size:82, color:'#ffffff', font:'TikTokDisplay' };
    items.push(selected);
    syncControls();
    textInput.focus();
    textInput.select();
    render();
  });
  document.getElementById('thumbnailBackground').addEventListener('input', event => { background = event.target.value; render(); });
  textInput.addEventListener('input', () => { if (selected?.type === 'text') { selected.text = textInput.value; render(); } });
  fontSizeInput.addEventListener('input', () => {
    if (selected?.type !== 'text') return;
    selected.size = Math.max(12, Math.min(220, Number(fontSizeInput.value) || 82));
    render();
  });
  textColorInput.addEventListener('input', () => { if (selected?.type === 'text') { selected.color = textColorInput.value; render(); } });
  fontFamilyInput.addEventListener('change', () => { if (selected?.type === 'text') { selected.font = fontFamilyInput.value; render(); } });
  imageWidthInput.addEventListener('input', () => {
    if (selected?.type !== 'image') return;
    selected.width = Math.max(30, Math.min(1400, Number(imageWidthInput.value) || 30));
    render();
  });
  imageHeightInput.addEventListener('input', () => {
    if (selected?.type !== 'image') return;
    selected.height = Math.max(30, Math.min(1400, Number(imageHeightInput.value) || 30));
    render();
  });
  skewXInput.addEventListener('input', () => {
    if (selected?.type !== 'image') return;
    selected.skewX = Number(skewXInput.value);
    document.getElementById('thumbnailSkewXValue').value = selected.skewX + '°';
    render();
  });
  skewYInput.addEventListener('input', () => {
    if (selected?.type !== 'image') return;
    selected.skewY = Number(skewYInput.value);
    document.getElementById('thumbnailSkewYValue').value = selected.skewY + '°';
    render();
  });
  effectInput.addEventListener('change', () => { if (selected?.type === 'image') { selected.effect = effectInput.value; refreshEffect(); } });
  effectStrengthInput.addEventListener('input', () => {
    if (selected?.type !== 'image') return;
    selected.strength = Number(effectStrengthInput.value);
    document.getElementById('thumbnailEffectStrengthValue').value = selected.strength + '%';
    refreshEffect();
  });
  deleteButton.addEventListener('click', () => {
    if (!selected) return;
    items.splice(items.indexOf(selected), 1);
    selected = null;
    syncControls();
    render();
  });

  document.getElementById('thumbnailImageInput').addEventListener('change', event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(900 / image.width, 700 / image.height, 1);
      const source = document.createElement('canvas');
      source.width = Math.max(1, Math.round(image.width * scale));
      source.height = Math.max(1, Math.round(image.height * scale));
      source.getContext('2d').drawImage(image, 0, 0, source.width, source.height);
      const fit = Math.min(680 / source.width, 560 / source.height, 1);
      selected = {
        type:'image', image:source, x:640, y:360,
        width:source.width * fit, height:source.height * fit,
        skewX:0, skewY:0, effect:'none', strength:50, effectCache:null
      };
      items.push(selected);
      syncControls();
      render();
      URL.revokeObjectURL(image.src);
    };
    image.src = URL.createObjectURL(file);
    event.target.value = '';
  });

  function pointerPosition(event) {
    const rect = canvas.getBoundingClientRect();
    return { x:(event.clientX-rect.left)*canvas.width/rect.width, y:(event.clientY-rect.top)*canvas.height/rect.height };
  }
  canvas.addEventListener('pointerdown', event => {
    const point = pointerPosition(event);
    selected = [...items].reverse().find(item => {
      const bounds = itemBounds(item);
      return point.x >= bounds.x && point.x <= bounds.x+bounds.width && point.y >= bounds.y && point.y <= bounds.y+bounds.height;
    }) || null;
    dragging = selected ? { item:selected, dx:point.x-selected.x, dy:point.y-selected.y } : null;
    if (dragging) canvas.setPointerCapture(event.pointerId);
    syncControls();
    render();
  });
  canvas.addEventListener('pointermove', event => {
    if (!dragging) return;
    const point = pointerPosition(event);
    dragging.item.x = Math.max(0,Math.min(canvas.width,point.x-dragging.dx));
    dragging.item.y = Math.max(0,Math.min(canvas.height,point.y-dragging.dy));
    canvas.style.cursor = 'grabbing';
    render();
  });
  canvas.addEventListener('pointerup', () => { dragging=null; canvas.style.cursor=selected?'grab':'default'; });
  canvas.addEventListener('pointercancel', () => { dragging=null; });

  document.getElementById('downloadThumbnailBtn').addEventListener('click', () => {
    render(false);
    canvas.toBlob(blob => {
      render();
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'ihtx-thumbnail.png';
      link.click();
      URL.revokeObjectURL(url);
    }, 'image/png');
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && creator.classList.contains('is-open')) closeCreator();
    if ((event.key === 'Delete' || event.key === 'Backspace') && selected && creator.classList.contains('is-open') && document.activeElement !== textInput) {
      items.splice(items.indexOf(selected), 1);
      selected = null;
      syncControls();
      render();
    }
  });
  render();
})();
