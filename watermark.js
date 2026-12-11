(() => {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const glCanvas = document.getElementById('glCanvas');
  const gl = glCanvas.getContext('webgl');
  const imageInput = document.getElementById('watermarkImageInput');
  const textInput = document.getElementById('watermarkTextInput');
  const enabledInput = document.getElementById('watermarkEnabled');
  const positionInput = document.getElementById('watermarkPosition');
  const sizeInput = document.getElementById('watermarkSize');
  const opacityInput = document.getElementById('watermarkOpacity');
  const blendModeInput = document.getElementById('watermarkBlendMode');
  const fileName = document.getElementById('watermarkFileName');
  let watermarkImage = null;
  let watermarkTexture = null;
  let overlayProgram = null;
  let overlayBuffer = null;
  let dirty = true;

  const vertexSource = 'attribute vec2 a_position; attribute vec2 a_texCoord; varying vec2 v_texCoord; void main(){ gl_Position=vec4(a_position,0.0,1.0); v_texCoord=a_texCoord; }';
  const fragmentSource = 'precision mediump float; varying vec2 v_texCoord; uniform sampler2D u_image; uniform sampler2D u_background; uniform float u_alpha; uniform float u_mode; uniform vec2 u_resolution; void main(){ vec4 layer=texture2D(u_image,v_texCoord); vec2 uv=gl_FragCoord.xy/u_resolution; vec3 base=texture2D(u_background,uv).rgb; vec3 color=layer.rgb; vec3 blended=color; if(u_mode>0.5&&u_mode<1.5) blended=base*color; else if(u_mode>1.5&&u_mode<2.5) blended=mix(2.0*base*color,1.0-2.0*(1.0-base)*(1.0-color),step(vec3(0.5),base)); else if(u_mode>2.5) blended=abs(base-color); float a=layer.a*u_alpha; gl_FragColor=vec4(mix(base,blended,a),1.0); }';

  function compileShader(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  function setupGl() {
    if (!gl || overlayProgram) return;
    const program = gl.createProgram();
    gl.attachShader(program, compileShader(gl.VERTEX_SHADER, vertexSource));
    gl.attachShader(program, compileShader(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    overlayProgram = program;
    overlayBuffer = gl.createBuffer();
    watermarkTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, watermarkTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  function makeWatermark() {
    const text = textInput.value.trim();
    if (!watermarkImage && !text) { canvas.width = 1; canvas.height = 1; dirty = false; return false; }
    const hasImage = !!watermarkImage;
    const maxLogo = 260;
    let logoW = 0, logoH = 0;
    if (hasImage) {
      const scale = Math.min(maxLogo / watermarkImage.width, maxLogo / watermarkImage.height, 1);
      logoW = Math.max(1, Math.round(watermarkImage.width * scale));
      logoH = Math.max(1, Math.round(watermarkImage.height * scale));
    }
    let fontSize = 112;
    ctx.font = '700 ' + fontSize + 'px Arial, sans-serif';
    const textWidth = text ? ctx.measureText(text).width : 0;
    if (textWidth > 900) fontSize = Math.max(34, fontSize * 900 / textWidth);
    ctx.font = '700 ' + fontSize + 'px Arial, sans-serif';
    const measuredTextWidth = text ? ctx.measureText(text).width : 0;
    const gap = hasImage && text ? 36 : 0;
    canvas.width = Math.max(1, Math.ceil((hasImage ? logoW : 0) + gap + measuredTextWidth + (hasImage && text ? 40 : 12)));
    canvas.height = Math.max(1, Math.ceil(Math.max(logoH, text ? fontSize * 1.35 : 0) + 12));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (hasImage) ctx.drawImage(watermarkImage, 6, (canvas.height - logoH) / 2, logoW, logoH);
    if (text) {
      const x = hasImage ? logoW + gap + 6 : 6;
      ctx.font = '700 ' + fontSize + 'px Arial, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(5, fontSize * .08);
      ctx.strokeStyle = 'rgba(0,0,0,.72)';
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = 'rgba(0,0,0,.6)';
      ctx.shadowBlur = 12;
      ctx.strokeText(text, x, canvas.height / 2);
      ctx.fillText(text, x, canvas.height / 2);
    }
    dirty = false;
    return true;
  }

  function uploadTexture() {
    if (!makeWatermark()) return false;
    setupGl();
    if (!gl || !watermarkTexture) return false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, watermarkTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    dirty = false;
    return true;
  }

  function drawWatermarkOverlay(backgroundTexture) {
    if (!enabledInput.checked || (!watermarkImage && !textInput.value.trim()) || !gl) return;
    try {
      if (dirty || !watermarkTexture) uploadTexture();
      if (!watermarkTexture) return;
      const W = glCanvas.width, H = glCanvas.height;
      let width = W * Number(sizeInput.value) / 100;
      let height = width * canvas.height / canvas.width;
      const marginX = W * .025, marginY = H * .035;
      const position = positionInput.value;
      let left = marginX, top = marginY;
      if (position === 'top-right') left = W - width - marginX;
      else if (position === 'bottom-left') top = H - height - marginY;
      else if (position === 'bottom-right') { left = W - width - marginX; top = H - height - marginY; }
      else if (position === 'center') { left = (W - width) / 2; top = (H - height) / 2; }
      const x0 = left / W * 2 - 1, x1 = (left + width) / W * 2 - 1;
      const y1 = 1 - top / H * 2, y0 = 1 - (top + height) / H * 2;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.useProgram(overlayProgram);
      gl.bindBuffer(gl.ARRAY_BUFFER, overlayBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0,y0,0,0,x1,y0,1,0,x0,y1,0,1,x1,y1,1,1]), gl.DYNAMIC_DRAW);
      const positionLocation = gl.getAttribLocation(overlayProgram, 'a_position');
      const texCoordLocation = gl.getAttribLocation(overlayProgram, 'a_texCoord');
      gl.enableVertexAttribArray(positionLocation);
      gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(texCoordLocation);
      gl.vertexAttribPointer(texCoordLocation, 2, gl.FLOAT, false, 16, 8);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, watermarkTexture);
      gl.uniform1i(gl.getUniformLocation(overlayProgram, 'u_image'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, backgroundTexture);
      gl.uniform1i(gl.getUniformLocation(overlayProgram, 'u_background'), 1);
      gl.uniform2f(gl.getUniformLocation(overlayProgram, 'u_resolution'), W, H);
      const blendModes = { adding: 0, multiply: 1, overlay: 2, difference: 3 };
      gl.uniform1f(gl.getUniformLocation(overlayProgram, 'u_mode'), blendModes[blendModeInput.value] ?? 0);
      gl.uniform1f(gl.getUniformLocation(overlayProgram, 'u_alpha'), Number(opacityInput.value) / 100);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.activeTexture(gl.TEXTURE0);
    } catch (error) {
      console.warn('Watermark overlay failed:', error);
    }
  }
  window.drawWatermarkOverlay = drawWatermarkOverlay;

  imageInput.addEventListener('change', event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      const scale = Math.min(1200 / image.width, 1200 / image.height, 1);
      const normalized = document.createElement('canvas');
      normalized.width = Math.max(1, Math.round(image.width * scale));
      normalized.height = Math.max(1, Math.round(image.height * scale));
      normalized.getContext('2d').drawImage(image, 0, 0, normalized.width, normalized.height);
      watermarkImage = normalized;
      fileName.textContent = file.name;
      enabledInput.checked = true;
      dirty = true;
      URL.revokeObjectURL(url);
    };
    image.onerror = () => { fileName.textContent = 'Could not load image'; URL.revokeObjectURL(url); };
    image.src = url;
    event.target.value = '';
  });
  textInput.addEventListener('input', () => { dirty = true; });
  [positionInput,sizeInput,opacityInput,enabledInput,blendModeInput].forEach(input => input.addEventListener('input', () => { dirty = true; }));
  sizeInput.addEventListener('input', () => { document.getElementById('watermarkSizeValue').value = sizeInput.value + '%'; });
  opacityInput.addEventListener('input', () => { document.getElementById('watermarkOpacityValue').value = opacityInput.value + '%'; });
  document.getElementById('clearWatermarkBtn').addEventListener('click', () => {
    watermarkImage = null;
    textInput.value = '';
    fileName.textContent = '';
    imageInput.value = '';
    dirty = true;
  });
})();
