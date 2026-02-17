/* main.js — Thing (fixed, Firebase online sync + IndexedDB fallback)
   Modified: notifications badge read-on-open, profile->post/reel opening,
   delete (publisher-only) for posts/reels, messages store added, login-save prompt,
   ready-for-online-messages stubs.
*/

/* Assumes firebase-app-compat, firebase-auth-compat, firebase-firestore-compat,
   firebase-storage-compat are loaded and firebase.initializeApp(firebaseConfig)
   happened in firebase.js
*/

(() => {
  "use strict";

  /* ---------------- Helpers ---------------- */
  const $ = id => document.getElementById(id);
  const qa = sel => Array.from(document.querySelectorAll(sel));

  function showToast(msg, t = 1400) {
    const el = $('toast');
    if (!el) {
      console.log('[toast]', msg);
      return;
    }
    el.textContent = msg;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), t);
  }

  function escapeHtml(s) {
    return (s || '').toString().replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);
  }

  /* ---------------- IndexedDB (local) ---------------- */
  const DB_NAME = 'ThingSocialDB_v3';
  const DB_VER = 3; // bumped to create messages store
  let DB = null;

  async function openDB() {
    if (DB) return DB;
    return new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('posts')) db.createObjectStore('posts', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('reels')) db.createObjectStore('reels', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('stories')) db.createObjectStore('stories', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('follows')) db.createObjectStore('follows', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('notifs')) db.createObjectStore('notifs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: 'id' });
      };
      req.onsuccess = e => { DB = e.target.result; res(DB); };
      req.onerror = e => rej(e);
    });
  }

  function tx(store, mode = 'readonly') {
    if (!DB) throw new Error('DB closed');
    return DB.transaction([store], mode).objectStore(store);
  }

  function addStore(store, obj) {
    return new Promise((res, rej) => {
      try {
        const r = tx(store, 'readwrite').add(obj);
        r.onsuccess = () => res();
        r.onerror = e => rej(e);
      } catch (e) { rej(e); }
    });
  }

  function putStore(store, obj) {
    return new Promise((res, rej) => {
      try {
        const r = tx(store, 'readwrite').put(obj);
        r.onsuccess = () => res();
        r.onerror = e => rej(e);
      } catch (e) { rej(e); }
    });
  }

  function getAllStore(store) {
    return new Promise((res, rej) => {
      try {
        const r = tx(store, 'readonly').getAll();
        r.onsuccess = () => res((r.result || []).sort((a, b) => (b.time || 0) - (a.time || 0)));
        r.onerror = e => rej(e);
      } catch (e) { rej(e); }
    });
  }

  function deleteStore(store, id) {
    return new Promise((res, rej) => {
      try {
        const r = tx(store, 'readwrite').delete(id);
        r.onsuccess = () => res();
        r.onerror = e => rej(e);
      } catch (e) { rej(e); }
    });
  }

  /* ---------------- Firebase helpers ---------------- */
  const auth = (window.firebase && window.firebase.auth && firebase.auth()) || null;
  const firestore = (window.firebase && window.firebase.firestore && firebase.firestore()) || null;
  const storage = (window.firebase && window.firebase.storage && firebase.storage()) || null;

  /* ---------------- User/profile handling (uses Firebase Auth uid) ---------------- */
  const USERS_KEY = 'thing_users_v3'; // local profile store (avatars, displayName)
  const CURRENT_KEY = 'thing_current_user_v3';
  const PRESERVE_LOGIN_KEY = 'thing_preserve_login_v3';

  function loadProfiles() {
    try { return JSON.parse(localStorage.getItem(USERS_KEY) || '{}'); } catch (e) { return {}; }
  }
  function saveProfiles(v) { localStorage.setItem(USERS_KEY, JSON.stringify(v)); }

  const LocalProfiles = {
    store: loadProfiles(),
    get(uid) {
      if (!uid) return { displayName: '', avatar: 'avatar.jpg', cover: 'cover-default.jpg' };
      return this.store[uid] || { displayName: uid, avatar: 'avatar.jpg', cover: 'cover-default.jpg' };
    },
    save(uid, data) {
      if (!uid) return;
      this.store[uid] = { ...(this.store[uid] || {}), ...data };
      saveProfiles(this.store);
    }
  };

  function setCurrentUser(uid) {
    // only persist to localStorage if user chose to preserve login
    const preserve = localStorage.getItem(PRESERVE_LOGIN_KEY) === 'true';
    if (uid) {
      window.currentUser = uid;
      if (preserve) localStorage.setItem(CURRENT_KEY, uid);
      else localStorage.removeItem(CURRENT_KEY);
    } else {
      window.currentUser = null;
      localStorage.removeItem(CURRENT_KEY);
    }
    syncProfileToUI();
  }
  function getCurrentUser() { return localStorage.getItem(CURRENT_KEY) || null; }

  /* ---------------- UI sync ---------------- */
  function syncProfileToUI() {
    const cur = getCurrentUser() || window.currentUser || null;
    window.currentUser = cur;
    const authScreen = $('authScreen');
    if (authScreen) {
      if (!cur) { authScreen.classList.remove('hidden'); authScreen.style.display = 'flex'; }
      else { authScreen.classList.add('hidden'); authScreen.style.display = 'none'; }
    }

    const prof = LocalProfiles.get(cur);
    if (prof) {
      if ($('profileName')) $('profileName').textContent = prof.displayName || cur || '';
      if ($('profileUsername')) $('profileUsername').textContent = cur ? '@' + cur : '';
      if ($('profileAvatar')) $('profileAvatar').src = prof.avatar || 'avatar.jpg';
      if ($('reelAuthorAvatar')) $('reelAuthorAvatar').src = prof.avatar || 'avatar.jpg';
      if ($('profileCover')) $('profileCover').src = prof.cover || 'cover-default.jpg';
    }
  }

  /* ---------------- Notifications (read-on-open) ---------------- */

  // add notif with seen:false
  async function addNotification(text) {
    await addStore('notifs', { id: Date.now() + Math.random(), text, time: Date.now(), seen: false });
    await renderNotifList();
  }

  // mark all as seen (when user opens panel)
  async function markAllNotifsSeen() {
    try {
      const arr = await getAllStore('notifs');
      for (const n of arr) {
        if (!n.seen) {
          n.seen = true;
          await putStore('notifs', n);
        }
      }
    } catch (e) { console.warn('markAllNotifsSeen', e); }
  }

  async function renderNotifList() {
    const arr = await getAllStore('notifs');
    const list = $('notifList'); if (!list) return;
    list.innerHTML = '';
    if (!arr.length) {
      list.innerHTML = '<div class="notif-item small-muted">لا إشعارات</div>';
      const badge = $('notifBadge'); if (badge) badge.classList.add('hidden');
      return;
    }
    // unread count
    const unread = arr.filter(n => !n.seen).length;
    arr.forEach(n => {
      const d = document.createElement('div'); d.className = 'notif-item';
      d.innerHTML = `<div>${escapeHtml(n.text)}</div><small class="small-muted">${new Date(n.time).toLocaleString()}</small>`;
      list.appendChild(d);
    });
    const badge = $('notifBadge'); if (badge) {
      if (unread > 0) { badge.textContent = unread; badge.classList.remove('hidden'); }
      else { badge.classList.add('hidden'); }
    }
  }

  /* ---------------- file helper ---------------- */
  function fileToDataURL(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej('fail');
      r.readAsDataURL(file);
    });
  }

  /* ---------------- Firestore sync (posts) ---------------- */
  async function sendPostToServer(localPost) {
    if (!firestore) return { ok: false, error: 'no-firestore' };
    try {
      const payload = {
        content: (localPost.text || localPost.content || '').toString(),
        author: localPost.author || null,
        media: localPost.media || [],
        likes: localPost.likes || 0,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      const ref = await firestore.collection('posts').add(payload);
      const doc = await ref.get();
      // mark local as synced
      localPost.remote_id = ref.id;
      localPost.synced = true;
      try { await putStore('posts', localPost); } catch (e) { console.warn('putStore failed', e); }
      return { ok: true, data: doc.data(), id: ref.id };
    } catch (e) {
      console.warn('sendPostToServer error', e);
      return { ok: false, error: e };
    }
  }

  async function syncLocalPostsToServer() {
    if (!firestore) return;
    try {
      const posts = await getAllStore('posts');
      for (const p of posts) {
        if (!p.synced && !p.remote_id) {
          await sendPostToServer(p);
          await new Promise(r => setTimeout(r, 120));
        }
      }
    } catch (e) { console.warn('syncLocalPostsToServer err', e); }
  }

  async function fetchPostsOnlineFirst() {
    // try server
    if (firestore) {
      try {
        const snap = await firestore.collection('posts').orderBy('createdAt', 'desc').get();
        const data = snap.docs.map(d => ({ id: d.id, ...d.data(), created_at: d.data().createdAt ? d.data().createdAt.toDate() : null }));
        return { source: 'remote', posts: data };
      } catch (e) { console.warn('fetch remote posts failed', e); }
    }
    // fallback local
    try {
      const local = await getAllStore('posts');
      return { source: 'local', posts: local };
    } catch (e) { return { source: 'empty', posts: [] }; }
  }

  /* ---------------- Render helpers ---------------- */
  function renderPostsArray(posts, targetEl) {
    const feed = targetEl;
    if (!feed) return;
    feed.innerHTML = '';
    if (!posts || posts.length === 0) {
      feed.innerHTML = `<div class="post-card"><div class="small-muted">لا يوجد منشورات — انشر أول منشور ✨</div></div>`;
      return;
    }

    posts.forEach(post => {
      const text = post.content || post.text || post.post || '';
      const time = post.created_at ? new Date(post.created_at).toLocaleString() : (post.time ? new Date(post.time).toLocaleString() : '');
      const id = post.id || post.remote_id || post.id_local || (Date.now() + Math.random());
      const prof = LocalProfiles.get(post.author || '');
      const el = document.createElement('article'); el.className = 'post-card'; el.dataset.id = id; el.id = id;
      const mediaHtml = (post.media || []).map(m => m.type === 'video' ? `<video controls src="${m.src}" class="post-media"></video>` : `<img src="${m.src}" class="post-media">`).join('');
      el.innerHTML = `
        <div class="post-header">
          <div class="left">
            <div class="avatar">${ prof.avatar ? `<img class="avatar-img" src="${prof.avatar}" style="width:44px;height:44px;object-fit:cover;border-radius:50%">` : escapeHtml((prof.displayName || '').charAt(0)) }</div>
            <div>
              <div class="username">${escapeHtml(prof.displayName || (post.author || ''))}</div>
              <div class="small-muted">${time}</div>
            </div>
          </div>
          <div class="right">
            <button class="ctrl-btn post-menu" data-id="${id}">⋮</button>
          </div>
        </div>
        <div class="post-content"><p>${escapeHtml(text || '')}</p></div>
        <div class="post-preview">${mediaHtml}</div>
        <div class="post-actions">
          <button class="like-btn" data-id="${id}">🖤 <span class="likes-count">${post.likes || 0}</span></button>
          <button class="comment-toggle" data-id="${id}">💬</button>
          <button class="save-post" data-id="${id}">🔖</button>
        </div>`;
      feed.appendChild(el);
    });
  }

  /* ---------------- Feed render (online-first) ---------------- */
  async function renderFeed() {
    const feed = $('feed'); if (!feed) return;
    feed.innerHTML = '<p class="muted">جاري التحميل...</p>';
    try {
      const res = await fetchPostsOnlineFirst();
      if (res.source === 'remote') {
        // map created_at dates already handled in fetch
        renderPostsArray(res.posts, feed);
        return;
      } else {
        const posts = await getAllStore('posts');
        renderPostsArray(posts, feed);
        return;
      }
    } catch (e) {
      console.error('renderFeed error', e);
      const posts = await getAllStore('posts');
      renderPostsArray(posts, feed);
    }
  }

  /* ---------------- Publish post (local + try server) ---------------- */
  async function publishLocalPostAndSync(text, media) {
    const obj = { id: Date.now() + Math.random(), author: window.currentUser || null, text, media: media || [], likes: 0, comments: [], time: Date.now(), synced: false };
    await addStore('posts', obj);
    await renderFeed(); await renderProfilePosts();
    // background sync
    sendPostToServer(obj).then(res => {
      if (res && res.ok) showToast('نُشر و تزامن أونلاين ✅');
      else showToast('نُشر محليًا — نحاول المزامنة لاحقًا');
    }).catch(() => showToast('نُشر محليًا — نحاول المزامنة لاحقًا'));
  }

  /* ---------------- Publish UI hooks (image/video pick, post publish) ---------------- */
  let currentSelectedFile = null;
  $('pickImage')?.addEventListener('click', () => $('postImage')?.click());
  $('postImage')?.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    currentSelectedFile = f;
    const p = $('postPreview'); if (!p) return; p.innerHTML = '';
    if (f.type.startsWith('video')) {
      const v = document.createElement('video'); v.src = URL.createObjectURL(f); v.controls = true; v.style.maxWidth = '320px'; p.appendChild(v);
    } else {
      const img = document.createElement('img'); img.src = URL.createObjectURL(f); img.style.maxWidth = '320px'; img.style.borderRadius = '8px'; p.appendChild(img);
    }
  });

  $('publishPost')?.addEventListener('click', async () => {
    if (!window.currentUser) { showToast('سجل دخول أولاً'); return; }
    const text = ($('postText')?.value || '').trim();
    if (!text && !currentSelectedFile) { showToast('أضف نص أو ملف'); return; }
    const media = [];
    if (currentSelectedFile) {
      const data = await fileToDataURL(currentSelectedFile);
      media.push({ type: currentSelectedFile.type.startsWith('video') ? 'video' : 'image', src: data });
    }
    await publishLocalPostAndSync(text, media);
    // reset
    if ($('postText')) $('postText').value = '';
    if ($('postPreview')) $('postPreview').innerHTML = '';
    currentSelectedFile = null;
    addNotification(`${LocalProfiles.get(window.currentUser).displayName || 'مستخدم'} نشر منشور`);
  });

  /* ---------------- Feed interactions (likes / save / comments open / menu) ---------------- */
  $('feed')?.addEventListener('click', async e => {
    const likeBtn = e.target.closest('.like-btn');
    const commentToggle = e.target.closest('.comment-toggle');
    const saveBtn = e.target.closest('.save-post');
    const postMenuBtn = e.target.closest('.post-menu');

    if (likeBtn) {
      if (!window.currentUser) { showToast('سجل دخول'); return; }
      const id = likeBtn.dataset.id;
      const posts = await getAllStore('posts');
      const post = posts.find(p => String(p.id) === String(id) || String(p.remote_id) === String(id));
      if (!post) return;
      const lk = `like_post_${id}_${window.currentUser}`;
      if (localStorage.getItem(lk)) {
        post.likes = Math.max(0, (post.likes || 0) - 1);
        localStorage.removeItem(lk);
      } else {
        post.likes = (post.likes || 0) + 1;
        localStorage.setItem(lk, '1');
      }
      await putStore('posts', post);
      const likesEl = document.querySelector(`.post-card[data-id="${id}"] .likes-count`);
      if (likesEl) likesEl.textContent = post.likes || 0;
      await renderProfilePosts();
    } else if (commentToggle) {
      const id = commentToggle.dataset.id;
      openCommentsForPost(id);
    } else if (saveBtn) {
      if (!window.currentUser) { showToast('سجل دخول'); return; }
      const id = saveBtn.dataset.id;
      const key = `thing_saved_${window.currentUser}`;
      const arr = JSON.parse(localStorage.getItem(key) || '[]');
      if (!arr.includes(id)) { arr.push(id); localStorage.setItem(key, JSON.stringify(arr)); showToast('تم الحفظ'); renderProfileSaved(); }
      else showToast('مخزن');
    } else if (postMenuBtn) {
      // show menu: options: delete (if owner), view
      const id = postMenuBtn.dataset.id;
      const posts = await getAllStore('posts');
      const post = posts.find(p => String(p.id) === String(id) || String(p.remote_id) === String(id));
      if (!post) return;
      const isOwner = window.currentUser && post.author === window.currentUser;
      // simple contextual menu
      const menu = document.createElement('div'); menu.className = 'context-menu';
      menu.innerHTML = `<div class="ctx-item" data-act="view">عرض المنشور</div>` + (isOwner ? `<div class="ctx-item danger" data-act="delete">حذف المنشور</div>` : '');
      document.body.appendChild(menu);
      // position
      const rect = postMenuBtn.getBoundingClientRect();
      menu.style.position = 'fixed'; menu.style.left = `${rect.left}px`; menu.style.top = `${rect.bottom + 6}px`; menu.style.zIndex = 9999;
      function cleanup() { menu.remove(); document.removeEventListener('click', outside); }
      function outside(ev) { if (!menu.contains(ev.target)) cleanup(); }
      document.addEventListener('click', outside);
      menu.addEventListener('click', async (ev) => {
        const act = ev.target.dataset.act;
        if (act === 'view') {
          openPost(id);
        } else if (act === 'delete') {
          if (!isOwner) { showToast('ليس لك حق الحذف'); cleanup(); return; }
          if (!confirm('متأكد تحذف المنشور نهائياً؟')) { cleanup(); return; }
          // delete locally
          await deleteStore('posts', post.id);
          // try delete remote
          try {
            if (post.remote_id && firestore) {
              await firestore.collection('posts').doc(post.remote_id).delete();
            }
          } catch (e) { console.warn('remote delete post failed', e); }
          showToast('حُذف المنشور');
          await renderFeed(); await renderProfilePosts();
        }
        cleanup();
      });
    }
  });

  /* ---------------- Comments overlay for posts ---------------- */
  async function openCommentsForPost(postId) {
    const modal = $('commentsModal'), list = $('commentsList');
    if (!modal || !list) return;
    modal.classList.remove('hidden'); modal.style.display = 'flex';
    const posts = await getAllStore('posts');
    const post = posts.find(p => String(p.id) === String(postId) || String(p.remote_id) === String(postId));
    if (!post) { list.innerHTML = '<div class="small-muted">المنشور غير موجود</div>'; return; }
    const render = () => {
      list.innerHTML = '';
      (post.comments || []).forEach(c => {
        const d = document.createElement('div'); d.className = 'comment';
        d.innerHTML = `<strong>${escapeHtml(c.user)}</strong><div>${escapeHtml(c.text)}</div><small class="small-muted">${new Date(c.time).toLocaleString()}</small>`;
        list.appendChild(d);
      });
      if (!(post.comments || []).length) list.innerHTML = '<div class="small-muted">لا تعليقات بعد</div>';
    };
    render();
    $('submitComment').onclick = async () => {
      const txt = ($('commentInput')?.value || '').trim(); if (!txt) return;
      post.comments = post.comments || [];
      post.comments.push({ user: LocalProfiles.get(window.currentUser).displayName || window.currentUser, text: txt, time: Date.now() });
      await putStore('posts', post);
      if ($('commentInput')) $('commentInput').value = '';
      render();
      showToast('تعليقك انحفظ');
    };
  }
  $('closeComments')?.addEventListener('click', () => { $('commentsModal')?.classList.add('hidden'); if ($('commentsModal')) $('commentsModal').style.display = 'none'; });

  /* ---------------- Profile renders (posts / reels / saved) ---------------- */
  async function renderProfilePosts() {
    const el = $('profilePosts'); if (!el) return;
    el.innerHTML = '';
    const posts = await getAllStore('posts');
    const mine = posts.filter(p => p.author === window.currentUser);
    $('statPosts') && ($('statPosts').textContent = mine.length);
    if (!mine.length) { el.innerHTML = '<div class="small-muted">لا منشورات</div>'; return; }
    mine.forEach(p => {
      const c = document.createElement('div'); c.className = 'profile-post-card';
      c.id = `pf_post_${p.id}`;
      if (p.media && p.media[0]) {
        const m = p.media[0];
        if (m.type === 'image') c.innerHTML = `<img src="${m.src}">`;
        else c.innerHTML = `<video src="${m.src}" muted loop></video>`;
      } else c.innerHTML = `<div style="padding:12px">${escapeHtml(p.text || '')}</div>`;
      // click opens the post in feed (index)
      c.addEventListener('click', () => openPost(p.id));
      el.appendChild(c);
    });
  }

  async function renderProfileReels() {
    const el = $('profileReelsGrid'); if (!el) return;
    el.innerHTML = '';
    const reels = await getAllStore('reels');
    const mine = reels.filter(r => r.author === window.currentUser);
    $('statReels') && ($('statReels').textContent = mine.length);
    if (!mine.length) { el.innerHTML = '<div class="small-muted">لا ريلز</div>'; return; }
    mine.forEach(r => {
      const card = document.createElement('div'); card.className = 'profile-reel-card'; card.id = `pf_reel_${r.id}`;
      const thumb = r.cover || r.poster || (r.media && r.media[0] && r.media[0].src) || 'avatar.jpg';
      card.innerHTML = `<div style="overflow:hidden;border-radius:10px"><img src="${thumb}" style="width:100%;height:120px;object-fit:cover"></div>`;
      card.addEventListener('click', () => { // open reel in reels page
        // set currentIndex later by locating reel index in renderReelsGrid
        localStorage.setItem('openReel', r.id);
        window.location.href = 'index.html'; // main page will switch to reels tab and open it
      });
      el.appendChild(card);
    });
  }

  async function renderProfileSaved() {
    const el = $('profileSavedGrid'); if (!el) return;
    el.innerHTML = '';
    const key = `thing_saved_${window.currentUser}`;
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    const posts = await getAllStore('posts');
    arr.forEach(id => {
      const p = posts.find(x => String(x.id) === String(id) || String(x.remote_id) === String(id));
      if (!p) return;
      const card = document.createElement('div'); card.className = 'profile-reel-card';
      if (p.media && p.media[0]) {
        const m = p.media[0];
        if (m.type === 'image') card.innerHTML = `<img src="${m.src}" style="width:100%;height:120px;object-fit:cover;border-radius:8px">`;
        else card.innerHTML = `<video src="${m.src}" style="width:100%;height:120px;object-fit:cover;border-radius:8px" controls></video>`;
      } else card.innerHTML = `<div style="padding:12px">${escapeHtml(p.text || '')}</div>`;
      card.addEventListener('click', () => openPost(p.id));
      el.appendChild(card);
    });
  }

  /* ---------------- Reels publish flow (quick publish) ---------------- */
  let quickReelFile = null;
  $('pickReel')?.addEventListener('click', () => $('postReelFile')?.click());

  $('postReelFile')?.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    quickReelFile = f;
    $('reelQuickModal')?.classList.remove('hidden');

    const parent = $('reelQuickPreview')?.parentElement;
    if (parent) parent.querySelectorAll('.ratio-9-16,.ratio-1-1,.ratio-16-9').forEach(n => n.remove());

    const data = await fileToDataURL(f);
    const selected = document.querySelector('input[name="reelSize"]:checked');
    const ratioVal = selected ? selected.value : '9:16';
    const ratioClass = (ratioVal === '1:1') ? 'ratio-1-1' : (ratioVal === '16:9' ? 'ratio-16-9' : 'ratio-9-16');

    const wrapper = document.createElement('div');
    wrapper.className = ratioClass + ' reel-quick-preview-wrapper';

    if (f.type.startsWith('video')) {
      const v = document.createElement('video');
      v.src = data; v.controls = true; v.muted = true; v.playsInline = true;
      wrapper.appendChild(v);
    } else {
      const img = document.createElement('img'); img.src = data; wrapper.appendChild(img);
    }

    parent?.appendChild(wrapper);
    $('reelQuickPreview')?.classList.remove('hidden');
    if ($('reelQuickPublish')) $('reelQuickPublish').disabled = false;
  });

  $('reelQuickPublish')?.addEventListener('click', async () => {
    if (!window.currentUser) { showToast('سجل دخول'); return; }
    if (!quickReelFile) { showToast('لم تختر ملف'); return; }
    try {
      $('reelQuickPublish').disabled = true;
      const cap = ($('reelQuickCaption')?.value || '').trim();
      const size = document.querySelector('input[name="reelSize"]:checked')?.value || '9:16';
      const data = await fileToDataURL(quickReelFile);
      // try create poster (best-effort)
      let poster = null;
      try { poster = await makePosterFromVideo(data, size); } catch (e) { poster = null; }
      const obj = { id: Date.now() + Math.random(), author: window.currentUser, video: data, poster: poster || null, cover: poster || null, caption: cap, size, likes: 0, comments: [], time: Date.now(), synced: false };
      await addStore('reels', obj);
      showToast('نُشر 🎬');
      // reset modal & preview
      $('reelQuickModal')?.classList.add('hidden');
      $('reelQuickPreview')?.classList.add('hidden');
      const parent = $('reelQuickPreview')?.parentElement; if (parent) parent.querySelectorAll('.ratio-9-16,.ratio-1-1,.ratio-16-9').forEach(n => n.remove());
      if ($('reelQuickCaption')) $('reelQuickCaption').value = '';
      quickReelFile = null;
      await renderProfileReels(); await renderReelsGrid();
      addNotification(`${LocalProfiles.get(window.currentUser).displayName} نشر Reel`);
      // background attempt to sync to server (e.g. save in Firestore as 'reels' collection)
      if (firestore) {
        // minimal payload
        firestore.collection('reels').add({
          author: window.currentUser,
          caption: cap,
          poster: poster || null,
          video: null,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }).catch(e => console.warn('reel server save failed', e));
      }
    } catch (err) { console.error(err); showToast('فشل النشر'); }
    finally { if ($('reelQuickPublish')) $('reelQuickPublish').disabled = false; }
  });

  /* poster helper (best-effort, may fail on cross-origin / large videos) */
  function makePosterFromVideo(dataURL, size = '9:16') {
    return new Promise((res, rej) => {
      try {
        const v = document.createElement('video'); v.src = dataURL; v.muted = true; v.playsInline = true;
        v.addEventListener('loadeddata', () => {
          const w = v.videoWidth || 480, h = v.videoHeight || 270;
          let tw = 480, th = 852;
          if (size === '1:1') { tw = 720; th = 720; }
          if (size === '16:9') { tw = 960; th = 540; }
          const c = document.createElement('canvas'); c.width = tw; c.height = th;
          const ctx = c.getContext('2d');
          const scale = Math.max(tw / w, th / h);
          const sw = w * scale, sh = h * scale; const sx = (tw - sw) / 2, sy = (th - sh) / 2;
          try { ctx.drawImage(v, sx, sy, sw, sh); res(c.toDataURL('image/jpeg', 0.75)); } catch (e) { res(null); }
        });
        setTimeout(() => res(null), 1800);
      } catch (e) { res(null); }
    });
  }

  /* ---------------- Reels player & grid ---------------- */
  let reels = [], currentIndex = 0;

  async function loadReelsIntoPlayerAndShow() {
    reels = await getAllStore('reels');
    if (!reels.length) {
      const v = $('mainReelVideo'); if (v) { v.pause(); v.removeAttribute('src'); }
      if ($('reelLikes')) $('reelLikes').textContent = '0';
      if ($('reelCaptionDisplay')) $('reelCaptionDisplay').textContent = '';
      await renderReelsGrid(); return;
    }
    // if user opened a specific reel via profile link
    const requested = localStorage.getItem('openReel');
    if (requested) {
      const idx = reels.findIndex(r => String(r.id) === String(requested));
      if (idx >= 0) currentIndex = idx;
      localStorage.removeItem('openReel');
    } else {
      currentIndex = Math.min(currentIndex, reels.length - 1);
    }
    const reel = reels[currentIndex] || reels[0];
    const v = $('mainReelVideo');
    if (v) {
      v.src = reel.video || '';
      v.currentTime = 0; v.muted = false;
      v.play().catch(() => { });
    }
    if ($('reelLikes')) $('reelLikes').textContent = reel.likes || 0;
    if ($('reelCaptionDisplay')) $('reelCaptionDisplay').textContent = reel.caption || '';
    if ($('reelIndexDisplay')) $('reelIndexDisplay').textContent = `${currentIndex + 1} / ${reels.length}`;
    if ($('reelAuthorAvatar')) $('reelAuthorAvatar').src = LocalProfiles.get(reel.author).avatar || 'avatar.jpg';
    await renderReelsGrid();
  }

  async function renderReelsGrid() {
    const wrap = $('reelsGridWrap'); if (!wrap) return;
    const arr = await getAllStore('reels'); wrap.innerHTML = '';
    if (!arr.length) { wrap.innerHTML = '<div class="container small-muted">لا ريلز بعد — انشر أول ريل!</div>'; return; }
    const grid = document.createElement('div'); grid.className = 'container grid-reels';
    grid.style.display = 'grid'; grid.style.gridTemplateColumns = 'repeat(auto-fill,minmax(160px,1fr))'; grid.style.gap = '10px';
    arr.forEach((r, idx) => {
      const card = document.createElement('div'); card.className = 'reel-card'; card.id = `reel_card_${r.id}`;
      const srcThumb = r.cover || r.poster || (r.media && r.media[0] && r.media[0].src) || '';
      // add small menu for owner
      const isOwner = window.currentUser && r.author === window.currentUser;
      card.innerHTML = `<div style="border-radius:8px;overflow:hidden;position:relative">
          <img src="${srcThumb}" style="width:100%;height:180px;object-fit:cover">
          ${isOwner ? `<button class="reel-menu" data-id="${r.id}" style="position:absolute;right:6px;top:6px;background:rgba(0,0,0,0.5);border-radius:6px;border:none;color:#fff;padding:4px">⋮</button>` : ''}
        </div>`;
      card.addEventListener('click', async (ev) => {
        // if clicked menu, let menu handler handle
        if (ev.target.closest('.reel-menu')) return;
        currentIndex = idx;
        qa('.nav-item').forEach(b => b.classList.remove('active'));
        const navReels = document.querySelector('.nav-item[data-page="reels"]');
        if (navReels) navReels.classList.add('active');
        qa('.page').forEach(p => p.classList.remove('active'));
        const reelsPage = $('reels');
        if (reelsPage) reelsPage.classList.add('active');
        await loadReelsIntoPlayerAndShow();
      });
      grid.appendChild(card);
    });
    wrap.appendChild(grid);
  }

  /* reel menu handler (delegated) */
  document.body.addEventListener('click', async (e) => {
    const rm = e.target.closest('.reel-menu');
    if (!rm) return;
    const id = rm.dataset.id;
    const arr = await getAllStore('reels');
    const reel = arr.find(x => String(x.id) === String(id));
    if (!reel) return;
    const isOwner = window.currentUser && reel.author === window.currentUser;
    const menu = document.createElement('div'); menu.className = 'context-menu';
    menu.innerHTML = `<div class="ctx-item" data-act="view">عرض الـReel</div>` + (isOwner ? `<div class="ctx-item danger" data-act="delete">حذف الـReel</div>` : '');
    document.body.appendChild(menu);
    const rect = rm.getBoundingClientRect();
    menu.style.position = 'fixed'; menu.style.left = `${rect.left}px`; menu.style.top = `${rect.bottom + 6}px`; menu.style.zIndex = 9999;
    function cleanup() { menu.remove(); document.removeEventListener('click', outside); }
    function outside(ev) { if (!menu.contains(ev.target)) cleanup(); }
    document.addEventListener('click', outside);
    menu.addEventListener('click', async (ev) => {
      const act = ev.target.dataset.act;
      if (act === 'view') {
        // open reels tab and show
        localStorage.setItem('openReel', id);
        window.location.href = 'index.html';
      } else if (act === 'delete') {
        if (!isOwner) { showToast('ليس لك حق الحذف'); cleanup(); return; }
        if (!confirm('متأكد تحذف الـReel نهائياً؟')) { cleanup(); return; }
        // delete local
        await deleteStore('reels', reel.id);
        // try delete remote
        try {
          if (reel.remote_id && firestore) await firestore.collection('reels').doc(reel.remote_id).delete();
        } catch (e) { console.warn('remote delete reel failed', e); }
        showToast('حُذف الـReel');
        await renderReelsGrid(); await renderProfileReels();
      }
      cleanup();
    });
  });

  /* like current reel */
  $('likeBtn')?.addEventListener('click', async () => {
    if (!window.currentUser) { showToast('سجل دخول'); return; }
    const arr = await getAllStore('reels'); const reel = arr[currentIndex]; if (!reel) return;
    const key = `like_reel_${reel.id}_${window.currentUser}`;
    if (localStorage.getItem(key)) { reel.likes = Math.max(0, (reel.likes || 0) - 1); localStorage.removeItem(key); }
    else { reel.likes = (reel.likes || 0) + 1; localStorage.setItem(key, '1'); }
    await putStore('reels', reel); if ($('reelLikes')) $('reelLikes').textContent = reel.likes || 0;
    await renderReelsGrid(); await renderProfileReels();
  });

  /* comments for reels */
  $('openCommentsBtn')?.addEventListener('click', async () => {
    const arr = await getAllStore('reels'); const reel = arr[currentIndex]; if (!reel) return; openCommentsForReel(reel);
  });

  async function openCommentsForReel(reel) {
    const modal = $('commentsModal'); if (!modal) return; modal.classList.remove('hidden'); modal.style.display = 'flex';
    const list = $('commentsList'); if (!list) return;
    const render = () => {
      list.innerHTML = '';
      (reel.comments || []).forEach(c => {
        const d = document.createElement('div'); d.className = 'comment';
        d.innerHTML = `<strong>${escapeHtml(c.user)}</strong><div>${escapeHtml(c.text)}</div><small class="small-muted">${new Date(c.time).toLocaleString()}</small>`;
        list.appendChild(d);
      });
      if (!(reel.comments || []).length) list.innerHTML = '<div class="small-muted">لا تعليقات</div>';
    };
    render();
    $('submitComment').onclick = async () => {
      const txt = ($('commentInput')?.value || '').trim(); if (!txt) return;
      reel.comments = reel.comments || [];
      reel.comments.push({ user: LocalProfiles.get(window.currentUser).displayName || window.currentUser, text: txt, time: Date.now() });
      await putStore('reels', reel);
      if ($('commentInput')) $('commentInput').value = '';
      render();
      showToast('تعليقك محفوظ');
    };
  }

  /* ---------------- Stories (add / cleanup / render) ---------------- */
  async function addStory(file) {
    if (!window.currentUser) { showToast('سجل دخول'); return; }
    const data = await fileToDataURL(file);
    const obj = { id: Date.now() + Math.random(), author: window.currentUser, data, type: file.type.startsWith('video') ? 'video' : 'image', time: Date.now() };
    await addStore('stories', obj);
    showToast('قصة نُشرت — تبقى 24 ساعة');
    await renderStoriesRow();
  }

  async function loadStoriesClean() {
    const all = await getAllStore('stories'); const now = Date.now();
    for (const s of all) if (now - s.time >= 24 * 3600 * 1000) await deleteStore('stories', s.id);
    await renderStoriesRow();
  }

  async function renderStoriesRow() {
    const row = $('storiesRow'); if (!row) return;
    row.innerHTML = '';
    const all = await getAllStore('stories');
    const grouped = {};
    all.forEach(s => { grouped[s.author] = grouped[s.author] || []; grouped[s.author].push(s); });
    const myAdd = document.createElement('div'); myAdd.className = 'my-story-circle';
    myAdd.innerHTML = `<img src="${LocalProfiles.get(window.currentUser).avatar || 'avatar.jpg'}"><div class="plus">+</div>`;
    myAdd.onclick = () => { const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*,video/*'; inp.onchange = e => addStory(e.target.files[0]); inp.click(); };
    row.appendChild(myAdd);
    Object.keys(grouped).forEach(author => {
      const latest = grouped[author].sort((a, b) => b.time - a.time)[0];
      const el = document.createElement('div'); el.className = 'my-story-circle';
      el.title = LocalProfiles.get(author).displayName || author;
      el.innerHTML = `<img src="${latest.data}">`;
      el.onclick = () => openStoryViewer(author);
      row.appendChild(el);
    });
    $('statStories') && ($('statStories').textContent = Object.keys(grouped).length);
  }

  /* story viewer */
  let storyList = [], storyIndex = 0, storyTimer = null;
  async function openStoryViewer(author) {
    const all = await getAllStore('stories'); storyList = all.filter(s => s.author === author).sort((a, b) => a.time - b.time);
    if (!storyList.length) { showToast('لا قصص'); return; } storyIndex = 0; showStoryAtIndex(0);
  }

  function showStoryAtIndex(i) {
    const s = storyList[i]; if (!s) return;
    const viewer = $('storyViewer'); if (!viewer) return; viewer.classList.remove('hidden');
    $('storyOwnerAvatar') && ($('storyOwnerAvatar').src = LocalProfiles.get(s.author).avatar || 'avatar.jpg');
    $('storyOwnerName') && ($('storyOwnerName').textContent = LocalProfiles.get(s.author).displayName || s.author);
    $('storyTime') && ($('storyTime').textContent = new Date(s.time).toLocaleString());
    const content = $('storyContent'); if (!content) return;
    content.innerHTML = s.type === 'video' ? `<video src="${s.data}" autoplay controls style="width:100%;height:100%;object-fit:cover"></video>` : `<img src="${s.data}" style="width:100%;height:100%;object-fit:cover">`;
    renderStoryProgress();
    if (storyTimer) clearTimeout(storyTimer);
    storyTimer = setTimeout(() => { if (storyIndex < storyList.length - 1) { storyIndex++; showStoryAtIndex(storyIndex); } else closeStoryViewer(); }, 7000);
  }

  function closeStoryViewer() { $('storyViewer')?.classList.add('hidden'); if (storyTimer) clearTimeout(storyTimer); }
  $('closeStoryBtn')?.addEventListener('click', closeStoryViewer);
  $('prevStoryBtn')?.addEventListener('click', () => { if (storyIndex > 0) { storyIndex--; showStoryAtIndex(storyIndex); } });
  $('nextStoryBtn')?.addEventListener('click', () => { if (storyIndex < storyList.length - 1) { storyIndex++; showStoryAtIndex(storyIndex); } else closeStoryViewer(); });

  function renderStoryProgress() {
    const row = $('storyProgressRow'); if (!row) return; row.innerHTML = '';
    (storyList || []).forEach((s, idx) => {
      const el = document.createElement('div'); el.style.flex = '1'; el.style.height = '6px';
      el.style.background = idx < storyIndex ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.12)';
      el.style.borderRadius = '4px'; el.style.marginInline = '4px';
      row.appendChild(el);
    });
  }

  /* ---------------- Search (simple) ---------------- */
  $('globalSearch')?.addEventListener('keydown', async e => {
    if (e.key !== 'Enter') return;
    const qv = ($('globalSearch').value || '').toLowerCase().trim();
    if (!qv) return;
    const posts = await getAllStore('posts');
    const found = posts.filter(p => (p.text || '').toLowerCase().includes(qv) || (LocalProfiles.get(p.author).displayName || p.author).toLowerCase().includes(qv));
    const feed = $('feed'); if (!feed) return;
    feed.innerHTML = `<h3 style="padding:8px;color:var(--muted)">نتائج البحث (${found.length})</h3>`;
    found.forEach(p => {
      const d = document.createElement('div'); d.className = 'post-card'; d.innerHTML = `<div style="padding:10px">${escapeHtml(p.text || '')}</div>`;
      feed.appendChild(d);
    });
  });

  /* ---------------- Themes (unchanged) ---------------- */
  const THEMES = [
    { id: 'light-blue', name: 'أزرق فاتح', vars: { '--bg': '#021526', '--card': '#071a2a', '--text': '#e8f7ff', '--muted': '#8fb6c9', '--accent': '#28b7ff', '--accent-2': '#86e0ff' } },
  ];

  function applyTheme(id) {
    const t = THEMES.find(x => x.id === id) || THEMES[0];
    Object.entries(t.vars).forEach(([k, v]) => document.documentElement.style.setProperty(k, v));
    localStorage.setItem('thing_theme_v3', id);
  }

  function renderThemeButtons() {
    const wrap = $('themeButtons'); if (!wrap) return;
    wrap.innerHTML = '';
    THEMES.forEach(t => {
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = t.name;
      const dot = document.createElement('span'); dot.style.display = 'inline-block'; dot.style.width = '10px'; dot.style.height = '10px'; dot.style.borderRadius = '50%'; dot.style.marginInlineStart = '8px'; dot.style.verticalAlign = 'middle'; dot.style.background = t.vars['--accent'] || '#ccc';
      b.prepend(dot); b.onclick = () => applyTheme(t.id); wrap.appendChild(b);
    });
  }

  /* ---------------- Settings reset ---------------- */
  $('factoryReset')?.addEventListener('click', () => {
    if (!confirm('أكيد تمسح كل شيء؟')) return;
    localStorage.clear();
    indexedDB.deleteDatabase(DB_NAME);
    showToast('تم المسح — إعادة تحميل');
    setTimeout(() => location.reload(), 800);
  });

  /* ---------------- Profile edit handlers ---------------- */
  $('changeAvatarBtn')?.addEventListener('click', () => $('chooseForAvatar')?.click());
  $('chooseForAvatar')?.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    const d = await fileToDataURL(f);
    LocalProfiles.save(window.currentUser, { avatar: d }); syncProfileToUI(); showToast('تم تحديث الصورة');
  });

  $('changeCoverBtn')?.addEventListener('click', () => $('chooseForCover')?.click());
  $('chooseForCover')?.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    const d = await fileToDataURL(f);
    LocalProfiles.save(window.currentUser, { cover: d }); syncProfileToUI(); showToast('تم تحديث الغلاف');
  });

  $('editProfileBtn')?.addEventListener('click', () => {
    const name = prompt('اسم جديد (كل 10 أيام)', LocalProfiles.get(window.currentUser).displayName || '');
    if (!name) return;
    const u = LocalProfiles.store[window.currentUser] || {};
    const now = Date.now();
    if (u && u.lastNameChange && now - u.lastNameChange < 10 * 24 * 3600 * 1000) { showToast('تقدر تغير الاسم كل 10 أيام'); return; }
    LocalProfiles.save(window.currentUser, { displayName: name, lastNameChange: now });
    syncProfileToUI(); showToast('تم تحديث الاسم');
  });

  /* ---------------- Auth handlers (Firebase) ---------------- */
  async function registerUserFirebase(email, password, displayName) {
    if (!auth) { showToast('Auth not configured'); return; }
    try {
      const res = await auth.createUserWithEmailAndPassword(email, password);
      const user = res.user;
      // update local profiles
      const uid = user.uid;
      LocalProfiles.save(uid, { displayName: displayName || (email.split('@')[0]), avatar: 'avatar.jpg', cover: 'cover-default.jpg', createdAt: Date.now() });
      // don't persist here — will be handled after user choice
      return { success: true, uid };
    } catch (e) { return { error: e.message || String(e) }; }
  }

  async function loginUserFirebase(email, password) {
    if (!auth) { showToast('Auth not configured'); return; }
    try {
      const res = await auth.signInWithEmailAndPassword(email, password);
      const user = res.user;
      // don't persist here — will be decided by user choice in caller
      return { success: true, uid: user.uid };
    } catch (e) { return { error: e.message || String(e) }; }
  }

  function logoutFirebase() {
    if (!auth) return;
    auth.signOut().then(() => {
      setCurrentUser(null);
      showToast('تم تسجيل الخروج');
    }).catch(e => { showToast('فشل تسجيل الخروج'); console.warn(e); });
  }

  // wire signup/login forms (if exist)
  $('signupForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('signupName')?.value.trim() || '';
    const email = $('signupEmail')?.value.trim() || '';
    const password = $('signupPassword')?.value || '';
    const r = await registerUserFirebase(email, password, name);
    if (r && r.error) { $('authError') && ($('authError').textContent = r.error, $('authError').classList.remove('hidden')); return; }
    $('authError') && $('authError').classList.add('hidden');
    $('signupForm').reset();
    // ask user whether to save login
    const save = confirm('هل تريد حفظ معلوماتك؟ (إذا اخترت لا سيحتاج تسجيل الدخول التالي)');
    localStorage.setItem(PRESERVE_LOGIN_KEY, save ? 'true' : 'false');
    // now set current user (do not rely on onAuthStateChanged alone)
    setCurrentUser(r.uid);
    await openDB(); await loadStoriesClean();
    renderThemeButtons(); await renderFeed(); await renderProfilePosts(); await renderProfileReels(); await renderStoriesRow(); await renderNotifList();
    showToast('تم التسجيل 🖤');
  });

  $('loginForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('loginEmail')?.value.trim() || '';
    const password = $('loginPassword')?.value || '';
    const r = await loginUserFirebase(email, password);
    if (r && r.error) { $('authError') && ($('authError').textContent = r.error, $('authError').classList.remove('hidden')); return; }
    $('authError') && $('authError').classList.add('hidden');
    $('loginForm')?.reset();
    const save = confirm('هل تريد حفظ معلوماتك؟ (إذا اخترت لا سيحتاج تسجيل الدخول التالي)');
    localStorage.setItem(PRESERVE_LOGIN_KEY, save ? 'true' : 'false');
    setCurrentUser(r.uid);
    await openDB(); await loadStoriesClean();
    await renderFeed(); await renderProfilePosts(); await renderProfileReels(); await renderStoriesRow(); await renderNotifList();
    showToast('تم تسجيل الدخول 🌚');
  });

  $('logoutBtn')?.addEventListener('click', () => { logoutFirebase(); });

  /* ---------------- Small UI: notif panel toggle (mark as seen on open) ---------------- */
  $('notifBtn')?.addEventListener('click', async () => {
    const panel = $('notifPanel'); if (!panel) return;
    panel.classList.toggle('show');
    if (panel.classList.contains('show')) {
      await renderNotifList();
      // mark as seen
      await markAllNotifsSeen();
      await renderNotifList();
      document.addEventListener('click', outsideNotif);
    } else document.removeEventListener('click', outsideNotif);
    function outsideNotif(ev) {
      if (!panel.contains(ev.target) && ev.target !== $('notifBtn')) { panel.classList.remove('show'); document.removeEventListener('click', outsideNotif); }
    }
  });

  $('clearNotifs')?.addEventListener('click', async () => {
    const arr = await getAllStore('notifs'); for (const n of arr) await deleteStore('notifs', n.id);
    renderNotifList(); showToast('تم مسح الإشعارات');
  });

  /* ---------------- Nav handling ---------------- */
  qa('.nav-item').forEach(btn => btn.addEventListener('click', async () => {
    qa('.nav-item').forEach(b => b.classList.remove('active')); btn.classList.add('active');
    const page = btn.dataset.page;
    qa('.page').forEach(p => p.classList.remove('active'));
    const pageEl = $(page); if (pageEl) pageEl.classList.add('active');

    if (page === 'reels') { await loadReelsIntoPlayerAndShow(); playReelSound(); } else stopReelSound();
    if (page === 'home') { await renderFeed(); await renderStoriesRow(); }
    if (page === 'profile') { await renderProfilePosts(); await renderProfileReels(); await renderProfileSaved(); }
  }));

  /* ---------------- Messages scaffolding (ready for online) ---------------- */
  // local messages store helpers (messages object store exists in DB)
  async function addMessageLocal(msg) {
    // msg = { id, from, to, text, time, seen:false, synced:false }
    await addStore('messages', msg);
  }
  async function getConversations() {
    const all = await getAllStore('messages');
    // group by other user id (simple)
    const conv = {};
    all.forEach(m => {
      const other = (m.from === window.currentUser) ? m.to : m.from;
      conv[other] = conv[other] || [];
      conv[other].push(m);
    });
    return conv;
  }
  // placeholder to send to server later
  async function sendMessageToServer(msg) {
    if (!firestore) return { ok: false, error: 'no-firestore' };
    // implement actual messages collection sync if desired
    try {
      const ref = await firestore.collection('messages').add({ ...msg, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
      return { ok: true, id: ref.id };
    } catch (e) { return { ok: false, error: e }; }
  }
  // render message list placeholder
  async function renderMessagesList() {
    const wrap = $('messagesList'); if (!wrap) return;
    const conv = await getConversations();
    wrap.innerHTML = '';
    Object.keys(conv).forEach(k => {
      const last = conv[k].sort((a,b)=>b.time-a.time)[0];
      const el = document.createElement('div'); el.className = 'conv-item';
      el.innerHTML = `<div class="conv-name">${escapeHtml(k)}</div><div class="conv-last small-muted">${escapeHtml(last.text || '')}</div>`;
      el.addEventListener('click', () => openConversation(k));
      wrap.appendChild(el);
    });
  }
  function openConversation(userId) {
    // prepare conversation UI; this is placeholder for future online linking
    localStorage.setItem('openConversation', userId);
    window.location.href = 'index.html';
  }

  /* ---------------- Init ---------------- */
  async function init() {
    try {
      await openDB();
    } catch (e) { console.warn('openDB failed', e); }
    // try background sync
    await syncLocalPostsToServer();
    const savedTheme = localStorage.getItem('thing_theme_v3') || 'light-blue';
    applyTheme(savedTheme);
    renderThemeButtons();
    // bind auth state (firebase)
    if (auth) {
      auth.onAuthStateChanged(async user => {
        if (user) {
          // set current user as uid (respect preserve flag)
          // ensure local profile exists
          LocalProfiles.save(user.uid, { displayName: user.displayName || (user.email ? user.email.split('@')[0] : user.uid), avatar: LocalProfiles.get(user.uid).avatar || 'avatar.jpg' });
          // setCurrentUser will persist only if user chose preserve
          setCurrentUser(user.uid);
          await openDB();
          await loadStoriesClean();
          await renderFeed(); await renderProfilePosts(); await renderProfileReels(); await renderReelsGrid(); await renderStoriesRow(); await renderNotifList();
          showToast('أهلاً — دخلت أونلاين 🖤');
        } else {
          // signed out
          setCurrentUser(null);
          showToast('غير مسجل — سجل دخول لتفعيل التطبيق');
        }
      });
    } else {
      // no firebase auth — still allow offline usage
      setCurrentUser(getCurrentUser());
      await renderFeed(); await renderProfilePosts(); await renderProfileReels(); await renderReelsGrid();
    }

    // misc UI
    setInterval(loadStoriesClean, 60 * 1000);
    showToast('تمام — Thing جاهز ومرتب 🖤', 1200);

    // on load: if openPost or openReel or openConversation present, handle them
    document.addEventListener('DOMContentLoaded', async () => {
      // open post if requested
      let postId = localStorage.getItem("openPost");
      if (postId) {
        let post = document.getElementById(postId);
        if (post) {
          post.scrollIntoView({behavior:"smooth", block:"center"});
          post.classList.add("highlight-post");
        } else {
          // if element not in current DOM (e.g., not loaded in feed), we try to render feed then scroll after slight delay
          await renderFeed();
          setTimeout(() => {
            let p2 = document.getElementById(postId);
            if (p2) { p2.scrollIntoView({behavior:"smooth", block:"center"}); p2.classList.add("highlight-post"); }
            else console.log("Post not found after render:", postId);
          }, 300);
        }
        localStorage.removeItem("openPost");
      }
      let openReelId = localStorage.getItem('openReel');
      if (openReelId) {
        // switch to reels page and open reel by id
        qa('.nav-item').forEach(b => b.classList.remove('active'));
        const navReels = document.querySelector('.nav-item[data-page="reels"]');
        if (navReels) navReels.classList.add('active');
        qa('.page').forEach(p => p.classList.remove('active'));
        const reelsPage = $('reels');
        if (reelsPage) reelsPage.classList.add('active');
        await loadReelsIntoPlayerAndShow();
        localStorage.removeItem('openReel');
      }
      const openConv = localStorage.getItem('openConversation');
      if (openConv) {
        // placeholder: navigate to messages UI
        // you can implement the messages page later
        localStorage.removeItem('openConversation');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);

  /* ---------------- Expose for debug ---------------- */
  window.Thing = {
    openDB, renderFeed, renderProfilePosts, renderProfileReels, renderReelsGrid, LocalProfiles, sendPostToServer, syncLocalPostsToServer,
    addMessageLocal, getConversations, sendMessageToServer
  };

  /* ---------------- Reels swipe (left/right) ---------------- */
  let startY = 0, isSwiping = false;
  const reelContainer = $('reels');
  if (reelContainer) {
    reelContainer.addEventListener('touchstart', e => { startY = e.touches[0].clientY; isSwiping = true; });
    reelContainer.addEventListener('touchend', async e => {
      if (!isSwiping) return;
      const endY = e.changedTouches[0].clientY; const diff = startY - endY;
      if (Math.abs(diff) < 60) return;
      if (diff > 0) { if (currentIndex < reels.length - 1) { currentIndex++; await loadReelsIntoPlayerAndShow(); } }
      else { if (currentIndex > 0) { currentIndex--; await loadReelsIntoPlayerAndShow(); } }
      isSwiping = false;
    });
  }

  /* ---------------- Home reel quick publish modal opener (if exists) ---------------- */
  $('homeAddReelBtn')?.addEventListener('click', () => {
    quickReelFile = null;
    if ($('reelQuickCaption')) $('reelQuickCaption').value = '';
    if ($('reelQuickPreview')) { $('reelQuickPreview').src = ''; $('reelQuickPreview').classList.add('hidden'); }
    if ($('reelQuickPublish')) $('reelQuickPublish').disabled = true;
    $('reelQuickModal')?.classList.remove('hidden');
    $('postReelFile')?.click();
  });

  function stopReelSound() { const v = $('mainReelVideo'); if (v) { v.pause(); v.muted = true; } }
  function playReelSound() { const v = $('mainReelVideo'); if (v) { v.muted = false; v.play().catch(() => { }); } }

  /* ---------------- Small test uploader (kept) ---------------- */
  const testFileInput = document.getElementById("postReelFile");
  if (testFileInput) {
    testFileInput.addEventListener("change", async (e)=>{
      const file = e.target.files[0];
      const user = firebase && firebase.auth && firebase.auth().currentUser;
      if(!user) return; //alert("سجل دخول أولاً");
      // note: left as debug helper; production uses publish flow above
      const path = `reels/test_${Date.now()}.mp4`;
      try {
        const uploadTask = firebase.storage().ref(path).put(file);
        uploadTask.on("state_changed",
          snapshot => console.log("progress:", snapshot.bytesTransferred, "/", snapshot.totalBytes),
          err => console.error("Error upload:", err),
          async () => {
            const url = await uploadTask.snapshot.ref.getDownloadURL();
            console.log("تم رفع الفيديو، URL:", url);
          }
        );
      } catch (e) { console.warn(e); }
    });
  }

  /* ---------------- Helpers for openPost (exposed previously) ---------------- */
  window.openPost = function(postId){
    localStorage.setItem("openPost", postId);
    window.location.href = "index.html";
  };

})();