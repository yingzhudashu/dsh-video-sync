window.__ModuleLoader__.load({
  id: '@local/video-generator-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const VIDEO_ID = '@local/video-generator-sync/video';
    const EXTENSIONS = ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'ogg'];
    const DICTIONARIES = {
      en: {
        title: 'Video',
        loading: 'Loading video…',
        failed: 'This video could not be played in the preview. Use Open with to play it in a desktop app.',
      },
      zh: {
        title: '视频',
        loading: '正在加载视频…',
        failed: '此视频无法在预览中播放，请使用“打开方式”在桌面应用中播放。',
      },
    };

    function parseFileAddress(address) {
      const prefix = 'dsh-resource://file/session/';
      if (typeof address !== 'string' || !address.startsWith(prefix)) return undefined;
      let rest = address.slice(prefix.length);
      const end = rest.search(/[?#]/);
      if (end >= 0) rest = rest.slice(0, end);
      const parts = rest.split('/');
      const sessionId = decodeURIComponent(parts.shift() || '');
      if (!sessionId || parts.length === 0) return undefined;
      try {
        return { sessionId, path: parts.map(decodeURIComponent).join('/') };
      } catch {
        return undefined;
      }
    }

    function videoUrl(path) {
      try {
        return new URL(`api/video?path=${encodeURIComponent(path)}`, document.baseURI).href;
      } catch {
        return undefined;
      }
    }

    function VideoBody(props) {
      const { content, resourceAddress, useResource, t } = props;
      const resource = useResource ? useResource('file')(resourceAddress) : undefined;
      const parsed = React.useMemo(() => parseFileAddress(resourceAddress), [resourceAddress]);
      const path = resource?.value?.absolutePath || parsed?.path;
      const version = resource?.value?.version;
      const url = React.useMemo(() => (path ? videoUrl(path) : undefined), [path]);
      const [state, setState] = React.useState('loading');

      React.useEffect(() => {
        setState('loading');
      }, [content?.revision, url]);

      React.useEffect(() => {
        if (state === 'ready' && version && content?.kind === 'renderer') content.loaded(version);
      }, [state, version, content?.revision, content?.kind]);

      if (!url || content?.kind !== 'renderer') {
        return h('div', { style: { padding: '24px', textAlign: 'center' } }, t('failed'));
      }

      const onLoadedMetadata = () => {
        setState('ready');
        if (version) content.loaded(version);
      };
      const onError = () => {
        setState('failed');
        content.failed();
      };

      return h('div', {
        style: {
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: '100%',
          minHeight: '240px',
          background: '#000',
          boxSizing: 'border-box',
        },
      },
      h('video', {
        key: content.revision,
        src: url,
        controls: true,
        preload: 'metadata',
        playsInline: true,
        style: { display: 'block', width: '100%', maxWidth: '100%', maxHeight: '100%' },
        onLoadedMetadata,
        onError,
      }),
      state === 'loading' && h('div', {
        style: {
          position: 'absolute',
          left: '50%',
          bottom: '16px',
          transform: 'translateX(-50%)',
          padding: '6px 12px',
          borderRadius: '999px',
          background: 'rgba(0,0,0,0.65)',
          color: '#fff',
          fontSize: '13px',
          pointerEvents: 'none',
        },
      }, t('loading')),
      state === 'failed' && h('div', {
        style: {
          position: 'absolute',
          left: '16px',
          right: '16px',
          bottom: '16px',
          padding: '10px 14px',
          borderRadius: '8px',
          background: 'rgba(0,0,0,0.75)',
          color: '#fff',
          fontSize: '13px',
          textAlign: 'center',
        },
      }, t('failed')));
    }

    return {
      inject: ['documentPreviews', 'slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('videoGeneratorSync');
        ctx.effect(() => ctx.locale.register('videoGeneratorSync', DICTIONARIES));
        ctx.effect(() => ctx.documentPreviews.register({
          id: VIDEO_ID,
          extensions: EXTENSIONS,
          binaryExtensions: EXTENSIONS,
          priority: 'extension',
          title: () => t('title'),
          loading: 'renderer',
          wrap: false,
        }));
        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register({
          name: 'sidebar.right.tab.document',
          key: VIDEO_ID,
          locale: 'videoGeneratorSync',
        }, VideoBody)));
      },
    };
  },
});
