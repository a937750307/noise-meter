  (function() {
    'use strict';

    // ========== State ==========
    var state = {
      isListening: false,
      currentDb: 0,
      maxDb: 0,
      averageDb: 0,
      error: null,
      permission: 'prompt',
      history: [],
      calibrationOffset: 100
    };

    var audioContext = null;
    var analyserNode = null;
    var microphoneNode = null;
    var silentGainNode = null;
    var mediaStream = null;
    var animationId = null;
    var listening = false;
    var lastUiUpdateAt = 0;
    var calibrationOffset = 100;
    var historyArr = [];

    // ========== DOM Elements ==========
    var $ = function(id) { return document.getElementById(id); };

    var elDbDisplay = $('dbDisplay');
    var elLevelBadge = $('levelBadge');
    var elStatusText = $('statusText');
    var elProgressFill = $('progressFill');
    var elMaxDb = $('maxDb');
    var elAvgDb = $('avgDb');
    var elTrendCount = $('trendCount');
    var elTrendPlaceholder = $('trendPlaceholder');
    var elTrendSvg = $('trendSvg');
    var elTrendLine = $('trendLine');
    var elBtnStart = $('btnStart');
    var elBtnStop = $('btnStop');
    var elCalOffset = $('calOffset');
    var elCalOffsetValue = $('calOffsetValue');
    var elErrorAlert = $('errorAlert');
    var elErrorMessage = $('errorMessage');
    var elPermissionAlert = $('permissionAlert');
    var elSecureContextAlert = $('secureContextAlert');

    // ========== Secure Context Check ==========
    if (window.isSecureContext === false) {
      elSecureContextAlert.style.display = 'flex';
    }

    // ========== Helpers ==========
    function clampDb(db) {
      return Math.max(0, Math.min(120, db));
    }

    function getNoiseLevel(db) {
      if (db < 30) return { level: '极安静', cssClass: 'level-quietest', textClass: 'db-text-quietest' };
      if (db < 50) return { level: '安静', cssClass: 'level-quiet', textClass: 'db-text-quiet' };
      if (db < 70) return { level: '正常', cssClass: 'level-normal', textClass: 'db-text-normal' };
      if (db < 90) return { level: '较吵', cssClass: 'level-noisy', textClass: 'db-text-noisy' };
      return { level: '很吵', cssClass: 'level-loud', textClass: 'db-text-loud' };
    }

    // ========== Audio Calculation ==========
    function calculateEstimatedDb(samples) {
      var sumSquares = 0;
      for (var i = 0; i < samples.length; i++) {
        var s = samples[i];
        sumSquares += s * s;
      }
      var rms = Math.sqrt(sumSquares / samples.length);
      if (!isFinite(rms) || rms <= 0) return 0;
      var dbfs = 20 * Math.log10(rms);
      return clampDb(dbfs + calibrationOffset);
    }

    // ========== Cleanup ==========
    function cleanupAudio() {
      listening = false;
      if (animationId) {
        cancelAnimationFrame(animationId);
        animationId = null;
      }
      if (microphoneNode) {
        try { microphoneNode.disconnect(); } catch(e) {}
        microphoneNode = null;
      }
      if (analyserNode) {
        try { analyserNode.disconnect(); } catch(e) {}
        analyserNode = null;
      }
      if (silentGainNode) {
        try { silentGainNode.disconnect(); } catch(e) {}
        silentGainNode = null;
      }
      if (audioContext) {
        audioContext.close().catch(function(){});
        audioContext = null;
      }
      if (mediaStream) {
        mediaStream.getTracks().forEach(function(track) { track.stop(); });
        mediaStream = null;
      }
    }

    // ========== Update UI ==========
    function updateUI() {
      var db = state.currentDb;
      var noiseInfo = getNoiseLevel(db);
      var hasSession = state.history.length > 0;
      var isListening = state.isListening;

      // Status text
      elStatusText.textContent = isListening ? '测量中' : (hasSession ? '已停止' : '未开始');

      // DB display
      if (isListening || hasSession) {
        elDbDisplay.innerHTML = db.toFixed(1) + ' <span class="unit">dB</span>';
        elDbDisplay.className = 'db-value ' + noiseInfo.textClass;
      } else {
        elDbDisplay.innerHTML = '&mdash; <span class="unit">dB</span>';
        elDbDisplay.className = 'db-value db-text-default';
      }

      // Level badge
      var badgeInfo;
      if (isListening) {
        badgeInfo = noiseInfo;
      } else if (hasSession) {
        badgeInfo = { level: '已停止', cssClass: 'level-stopped' };
      } else {
        badgeInfo = { level: '未开始', cssClass: 'level-idle' };
      }
      elLevelBadge.textContent = badgeInfo.level;
      elLevelBadge.className = 'level-badge ' + badgeInfo.cssClass;

      // Progress bar
      elProgressFill.style.width = Math.min(100, (state.currentDb / 120) * 100) + '%';

      // Stats
      elMaxDb.innerHTML = state.maxDb.toFixed(1) + ' <span class="stat-unit">dB</span>';
      elAvgDb.innerHTML = state.averageDb.toFixed(1) + ' <span class="stat-unit">dB</span>';

      // Buttons
      if (isListening) {
        elBtnStart.style.display = 'none';
        elBtnStop.style.display = 'inline-flex';
      } else {
        elBtnStart.style.display = 'inline-flex';
        elBtnStop.style.display = 'none';
      }

      // Trend chart
      var chartData = state.history.slice(-60);
      elTrendCount.textContent = '最近 ' + chartData.length + ' 次采样';

      if (chartData.length >= 2) {
        elTrendPlaceholder.style.display = 'none';
        elTrendSvg.style.display = 'block';
        var width = 240, height = 60, minDb = 0, maxDb = 120;
        var points = [];
        for (var i = 0; i < chartData.length; i++) {
          var x = (i / (chartData.length - 1)) * width;
          var y = height - ((chartData[i] - minDb) / (maxDb - minDb)) * height;
          points.push(x.toFixed(1) + ',' + Math.max(0, Math.min(height, y)).toFixed(1));
        }
        elTrendLine.setAttribute('points', points.join(' '));
      } else {
        elTrendPlaceholder.style.display = 'block';
        elTrendSvg.style.display = 'none';
      }
    }

    // ========== Audio Analysis Loop ==========
    function analyzeAudio() {
      if (!analyserNode || !listening) return;

      var bufferLength = analyserNode.frequencyBinCount;
      var dataArray = new Float32Array(bufferLength);
      analyserNode.getFloatTimeDomainData(dataArray);

      var db = calculateEstimatedDb(dataArray);
      var now = performance.now();

      if (now - lastUiUpdateAt >= 100) {
        lastUiUpdateAt = now;

        historyArr.push(db);
        if (historyArr.length > 120) historyArr.shift();

        var maxDb = Math.max.apply(null, historyArr);
        var sum = 0;
        for (var i = 0; i < historyArr.length; i++) sum += historyArr[i];
        var avgDb = sum / historyArr.length;

        state.currentDb = Math.round(db * 10) / 10;
        state.maxDb = Math.round(maxDb * 10) / 10;
        state.averageDb = Math.round(avgDb * 10) / 10;
        state.history = historyArr.slice();
        updateUI();
      }

      animationId = requestAnimationFrame(analyzeAudio);
    }

    // ========== Start Listening ==========
    window.startListening = function() {
      cleanupAudio();
      listening = true;
      state.isListening = true;
      state.error = null;
      elErrorAlert.style.display = 'none';
      elPermissionAlert.style.display = 'none';
      updateUI();

      navigator.mediaDevices.getUserMedia({ audio: true }).then(function(stream) {
        mediaStream = stream;

        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) throw new Error('当前浏览器不支持 AudioContext');

        audioContext = new AudioCtx();
        return audioContext.resume().then(function() {
          analyserNode = audioContext.createAnalyser();
          analyserNode.fftSize = 2048;
          analyserNode.smoothingTimeConstant = 0.85;

          microphoneNode = audioContext.createMediaStreamSource(stream);
          microphoneNode.connect(analyserNode);

          silentGainNode = audioContext.createGain();
          silentGainNode.gain.value = 0;
          analyserNode.connect(silentGainNode);
          silentGainNode.connect(audioContext.destination);

          historyArr = [];
          lastUiUpdateAt = 0;
          state.currentDb = 0;
          state.maxDb = 0;
          state.averageDb = 0;
          state.history = [];
          state.permission = 'granted';
          updateUI();

          analyzeAudio();
        });
      }).catch(function(error) {
        var errorMessage = '无法访问麦克风';
        if (error.name === 'NotAllowedError') {
          errorMessage = '麦克风权限被拒绝，请在浏览器设置中允许访问麦克风';
          state.permission = 'denied';
          elPermissionAlert.style.display = 'flex';
        } else if (error.name === 'NotFoundError') {
          errorMessage = '未找到麦克风设备';
        } else if (error.name === 'NotReadableError') {
          errorMessage = '麦克风被其他应用占用';
        } else if (error.name === 'SecurityError') {
          errorMessage = '当前环境不支持麦克风访问（需要 HTTPS 或 localhost）';
        }

        listening = false;
        state.isListening = false;
        state.error = errorMessage;
        elErrorMessage.textContent = errorMessage;
        elErrorAlert.style.display = 'flex';
        updateUI();
      });
    };

    // ========== Stop Listening ==========
    window.stopListening = function() {
      cleanupAudio();
      state.isListening = false;
      // Keep history/stats when stopped
      updateUI();
    };

    // ========== Calibration ==========
    window.updateCalibration = function() {
      var val = parseInt(elCalOffset.value, 10);
      calibrationOffset = val;
      state.calibrationOffset = val;
      elCalOffsetValue.textContent = val + ' dB';
    };

    // ========== Initial Render ==========
    updateUI();

  })();
