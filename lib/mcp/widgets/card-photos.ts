import { registerResource } from '../results';

export const CARD_PHOTOS_WIDGET_URI = 'ui://lotlister/card-photos-v1.html';
export const CARD_PHOTOS_META_KEY = 'lotlister/photos';

/**
 * Shows the photos cards_images_get returned. With delivery "widget" it also uploads them to the
 * conversation and passes their file ids as imageIds, the documented way to make widget images
 * visible to the model. Photo links come from the result's hidden _meta and expire in 10 minutes.
 */
const SCRIPT = String.raw`
(function () {
  var META_KEY = ${JSON.stringify(CARD_PHOTOS_META_KEY)};
  var root = document.getElementById('root');
  var shownKey = null;

  function pick(source) {
    if (!source || typeof source !== 'object') return null;
    var places = [source, source._meta, source.mcp_tool_result && source.mcp_tool_result._meta,
      source.call_tool_result && source.call_tool_result._meta, source.result && source.result._meta];
    for (var i = 0; i < places.length; i++) {
      if (places[i] && places[i][META_KEY]) return places[i][META_KEY];
    }
    return null;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function setStatus(text, bad) {
    var status = document.getElementById('status');
    if (!status) return;
    status.textContent = text;
    status.className = bad ? 'status bad' : 'status';
  }

  function render(data) {
    if (!data || data.key === shownKey) return;
    shownKey = data.key;
    root.textContent = '';
    root.appendChild(el('div', 'title', data.title || 'Card photos'));
    var grid = el('div', 'grid');
    (data.photos || []).forEach(function (photo) {
      var figure = el('figure');
      var img = document.createElement('img');
      img.alt = photo.label;
      img.src = photo.url;
      figure.appendChild(img);
      figure.appendChild(el('figcaption', '', photo.label));
      grid.appendChild(figure);
    });
    root.appendChild(grid);
    (data.flags || []).forEach(function (flag) { root.appendChild(el('div', 'flag', flag)); });
    root.appendChild(el('div', 'status', ''));
    root.lastChild.id = 'status';
    if (data.delivery === 'widget') share(data);
  }

  function share(data) {
    var api = window.openai;
    var saved = api && api.widgetState && api.widgetState.privateContent;
    if (saved && saved.sharedKey === data.key) {
      setStatus('These photos are already shared with ChatGPT.');
      return;
    }
    if (!api || typeof api.uploadFile !== 'function' || typeof api.setWidgetState !== 'function') {
      setStatus('This ChatGPT view cannot receive photos from LotLister.', true);
      return;
    }
    setStatus('Sharing photos with ChatGPT...');
    var photos = data.photos || [];
    Promise.all(photos.map(function (photo) {
      return fetch(photo.url, { credentials: 'omit' })
        .then(function (response) {
          if (!response.ok) throw new Error('Photo link failed (' + response.status + ')');
          return response.blob();
        })
        .then(function (blob) {
          var file = new File([blob], photo.fileName, { type: 'image/jpeg' });
          return api.uploadFile(file);
        })
        .then(function (uploaded) { return uploaded && uploaded.fileId; });
    })).then(function (ids) {
      var imageIds = ids.filter(Boolean);
      api.setWidgetState({
        modelContent: data.modelContent,
        privateContent: { sharedKey: data.key, cardId: data.cardId },
        imageIds: imageIds
      });
      setStatus('Shared ' + imageIds.length + ' photo' + (imageIds.length === 1 ? '' : 's') + ' with ChatGPT. Ask it to continue.');
    }).catch(function (error) {
      setStatus('Could not share the photos: ' + (error && error.message ? error.message : 'unknown error'), true);
    });
  }

  function refresh() {
    var api = window.openai;
    if (api) render(pick(api.toolResponseMetadata) || pick(api.toolOutput));
  }

  window.addEventListener('openai:set_globals', refresh);
  window.addEventListener('message', function (event) {
    var message = event.data;
    if (message && message.method === 'ui/notifications/tool-result') render(pick(message.params));
  });
  refresh();
})();
`;

const STYLE = `
:root { color-scheme: light dark; font: 13px/1.4 system-ui, sans-serif; }
body { margin: 0; padding: 12px; }
.title { font-weight: 600; margin-bottom: 8px; }
.grid { display: flex; gap: 10px; flex-wrap: wrap; }
figure { margin: 0; flex: 1 1 220px; max-width: 360px; }
img { width: 100%; border-radius: 8px; display: block; background: rgba(127,127,127,.15); }
figcaption { margin-top: 4px; opacity: .75; }
.flag { margin-top: 8px; color: #b45309; }
.status { margin-top: 8px; opacity: .8; }
.status.bad { color: #b91c1c; opacity: 1; }
`;

export function cardPhotosWidgetHtml(): string {
  const script = SCRIPT.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>LotLister card photos</title><style>${STYLE}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
}

registerResource({
  uri: CARD_PHOTOS_WIDGET_URI,
  name: 'LotLister card photos',
  description: 'Shows one card\'s photos and can share them with ChatGPT.',
  mimeType: 'text/html;profile=mcp-app',
  read(origin) {
    const domains = origin ? [origin] : [];
    return {
      uri: CARD_PHOTOS_WIDGET_URI,
      mimeType: 'text/html;profile=mcp-app',
      text: cardPhotosWidgetHtml(),
      _meta: {
        ui: {
          csp: { connectDomains: domains, resourceDomains: domains },
          prefersBorder: true,
          ...(origin ? { domain: origin } : {}),
        },
        'openai/widgetCSP': { connect_domains: domains, resource_domains: domains },
        'openai/widgetPrefersBorder': true,
        'openai/widgetDescription': 'Shows the card photos LotLister returned so you can compare them with the draft fields.',
      },
    };
  },
});
