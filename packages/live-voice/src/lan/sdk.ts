import { lanClientScript } from "../../../../internal/voice/lan-client-sdk.ts";

export const listenerSdk = (listenerPath: string) =>
	lanClientScript(
		String.raw`
  function id() { return global.crypto.randomUUID(); }
  function createAudio(client, assertOpen) {
    let active, busy = false, finishing = false, silenced = false;
    let generation = 0, captureEpoch = 0, detail = '';
    function snapshot() {
      return {
        type:'audio', mode:active?.mode ?? null, active:Boolean(active?.ready),
        busy, muted:active?.muted ?? false, speakerSilenced:silenced,
        audioBlocked:Boolean(active && active.context.state !== 'running'),
        dictationPartial:active?.transcript ?? '', detail,
        state:busy ? 'connecting' : active?.ready ? 'active' : 'idle'
      };
    }
    function notify() { client._emit('audio', snapshot()); }
    function error(message) {
      detail = message;
      client._emit('error', {type:'error',source:'audio',message});
      notify();
    }
    function release(current) {
      if (!current || current.released) return;
      current.released = true;
      if (active === current) active = undefined;
      current.socket?.close();
      current.stream?.getTracks().forEach(track => track.stop());
      current.node?.disconnect();
      void current.context.close().catch(() => {});
      notify();
    }
    function detach() {
      generation += 1;
      busy = false;
      finishing = false;
      release(active);
      notify();
    }
    function applyMute(current, muted) {
      if (current.muted === muted) return;
      current.muted = muted;
      current.pending = [];
      current.stream.getAudioTracks().forEach(track => { track.enabled = !muted; });
      current.node.port.postMessage({type:'input_muted',muted,epoch:++captureEpoch});
      notify();
    }
    async function status() {
      const current = active;
      if (current?.mode !== 'dictation' || !current.ready || finishing) return;
      try {
        const response = await fetch(listenerPath + '/state');
        if (!response.ok || current !== active) return;
        const {transcript} = await response.json();
        if (current === active && typeof transcript === 'string' && current.transcript !== transcript) {
          current.transcript = transcript;
          client._emit('dictation.partial', {type:'dictation.partial',text:transcript});
          notify();
        }
      } finally {
        if (current === active && !current.released) setTimeout(() => { void status().catch(() => {}); }, 350);
      }
    }
    function link(current) {
      const {context, node, stream} = current;
      const socket = new WebSocket(location.origin.replace('https:','wss:') + listenerPath + (current.ticket?'/arrival-audio':'/audio' + (current.mode === 'dictation' ? '?mode=dictation' : '')));
      current.socket = socket;
      socket.binaryType = 'arraybuffer';
      function present() {
        if (!current.released && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({type:'presentation',ready:!silenced && context.state === 'running' && typeof context.getOutputTimestamp === 'function'}));
      }
      current.present = present;
      socket.onopen = () => { if(current.ticket){socket.send(current.ticket);current.ticket=undefined;} present(); };
      context.onstatechange = () => { present(); notify(); };
      node.port.postMessage({type:'input_muted',muted:false,epoch:++captureEpoch});
      node.port.postMessage({type:'speaker_suppressed',suppressed:silenced});
      node.port.onmessage = ({data}) => {
        if (current.released) return;
        if (data.type === 'drained') {
          // Acknowledge at the hardware presentation clock, not the worklet render clock.
          const acknowledge = () => {
            if (current.released || socket.readyState !== WebSocket.OPEN) return;
            if (context.getOutputTimestamp().contextTime < data.time) { setTimeout(acknowledge,16); return; }
            socket.send(JSON.stringify({type:'drained',id:data.id}));
          };
          acknowledge();
        }
        if (data.type === 'playback_error' && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({type:'playback_error'}));
        if (data.type === 'capture' && data.epoch === captureEpoch && !current.muted) {
          if (current.ready && socket.readyState === WebSocket.OPEN) {
            if (socket.bufferedAmount < 48_000) socket.send(data.pcm);
          } else if (!current.arriving && current.pending.length < 100) current.pending.push(data.pcm);
        }
      };
      socket.onmessage = ({data}) => {
        if (current.released) return;
        if (data instanceof ArrayBuffer) { node.port.postMessage(data,[data]); return; }
        const value = JSON.parse(data);
        if (value.type === 'browser_transfer' && current.mode==='conversation' && current.ready && !current.moving) {
          if (!/^\/_listener\/[0-9a-f-]{36}$/.test(value.path) || !/^[a-f0-9]{64}$/.test(value.claim)) return;
          current.moving=true;
          applyMute(current,true);
          current.pending=[];
          socket.send(JSON.stringify({type:'transfer_ack',id:value.id}));
          void (async()=>{
            const until=Date.now()+55000;
            let found=false;
            while(active===current && Date.now()<until) {
              const ready=await fetch(value.path+'/arrival-ready',{redirect:'error',signal:AbortSignal.timeout(1500)}).catch(()=>null);
              if (ready?.ok && (await ready.json()).ready===true) {found=true;break;}
              await new Promise(resolve=>setTimeout(resolve,150));
            }
            if(active!==current) return;
            if(!found)throw new Error('Destination listener did not become ready');
            const res=await fetch(value.path+'/claim',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({claim:value.claim}),signal:AbortSignal.timeout(5000)});
            if(!res.ok)throw new Error('Destination did not accept the browser claim');
            const {ticket}=await res.json();
            if(active!==current)return;
            if(!/^[a-f0-9]{64}$/.test(ticket))throw new Error('Invalid browser arrival');
            sessionStorage.setItem('durable.voice'+value.path,ticket);
            release(current);
            location.replace(value.path+'/?bundled=1');
          })().catch(cause=>{release(current);error(cause.message);});
        } else if (current.moving) return;
        else if (value.type === 'ready') {
          if (current.ready) return;
          current.ready = true;
          if (!current.muted) for (const pcm of current.pending) socket.send(pcm);
          current.pending = [];
          busy = false;
          notify();
          void status().catch(() => {});
        } else if (value.type === 'mute') applyMute(current,value.muted);
        else if (value.type === 'error') error(value.message);
        else if (value.type === 'clear' || value.type === 'drain') node.port.postMessage(value);
      };
      socket.onerror = () => { if (!current.released) error('Browser audio connection failed'); };
      socket.onclose = () => {
        if (active === current && !current.moving) { busy = false; release(current); }
      };
      stream.getAudioTracks().forEach(track => track.onended = () => {
        if (active === current) detach();
      });
    }
    return {
      get state() { return snapshot(); },
      async providers() {
        assertOpen();
        const response = await fetch(listenerPath + '/state');
        if (!response.ok) throw new Error('Voice session is not paired');
        const {choices,provider} = await response.json();
        return {choices,provider};
      },
      async selectProvider(provider) {
        assertOpen();
        await client._post('/control', {action:'provider',provider});
      },
      async settings() {
        assertOpen();
        const response = await fetch(listenerPath + '/api/settings');
        const value = await response.json();
        if (!response.ok) throw new Error(value.error || 'Voice settings are unavailable');
        return value;
      },
      saveSettings(provider, patch, context) {
        return client._post('/api/settings', {provider,patch,context});
      },
      async start(mode = 'conversation') {
        assertOpen();
        if (!['conversation','dictation'].includes(mode)) throw new Error('Invalid audio mode');
        if (busy || finishing || active) throw new Error('Browser microphone is already active');
        detail = '';
        const ticket = ++generation;
        const context = new AudioContext({latencyHint:'balanced'});
        const arrivalKey='durable.voice'+listenerPath;
        const arrival=mode==='conversation' && sessionStorage.getItem(arrivalKey);
        const current = {context,mode,muted:false,pending:[],ready:false,arriving:Boolean(arrival),ticket:arrival};
        active = current;
        busy = true;
        notify();
        try {
          await context.resume();
          if (ticket !== generation) return;
          const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
          if (ticket !== generation) { stream.getTracks().forEach(track => track.stop()); return; }
          current.stream = stream;
          await context.audioWorklet.addModule(listenerPath + '/worklet.js');
          if (ticket !== generation) return;
          current.node = new AudioWorkletNode(context,'grok-audio',{outputChannelCount:[1]});
          context.createMediaStreamSource(stream).connect(current.node);
          current.node.connect(context.destination);
          if (arrival) sessionStorage.removeItem(arrivalKey);
          link(current);
        } catch (cause) {
          if (ticket !== generation) return;
          busy = false;
          release(current);
          throw cause;
        }
      },
      async stop(selection = {}) {
        assertOpen();
        if (active?.mode !== 'dictation') return this.cancel();
        if (finishing) return;
        const ticket = generation;
        finishing = true;
        try {
          await client.flushDraft();
          if (generation !== ticket) return;
          await client._post('/api/stop', {
            revision:client.draft.revision,
            selectionStart:selection.selectionStart, selectionEnd:selection.selectionEnd
          });
          if (generation === ticket) detach();
        } finally {
          if (generation === ticket) finishing = false;
        }
      },
      async cancel() {
        assertOpen();
        detach();
        await client._post('/api/stop', {cancel:true});
      },
      async setMuted(muted) {
        assertOpen();
        if (typeof muted !== 'boolean') throw new Error('Invalid mute state');
        await client._post('/control', {action:'mute',muted});
      },
      setSpeakerSilenced(value) {
        assertOpen();
        silenced = Boolean(value);
        active?.present?.();
        active?.node?.port.postMessage({type:'speaker_suppressed',suppressed:silenced});
        notify();
      },
      async resumeAudio() { assertOpen(); await active?.context.resume(); },
      _serverCommand() {},
      _pagehide: detach,
      _close: detach,
    };
  }
`,
		listenerPath,
	);
