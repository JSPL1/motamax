/* Click any .zoom button (data-full = image, data-cap = caption) to view it full size. */
(function () {
  'use strict';
  const lb = document.createElement('div');
  lb.className = 'sc-lb';
  lb.setAttribute('role', 'dialog');
  lb.setAttribute('aria-modal', 'true');
  lb.setAttribute('aria-label', 'Image viewer');
  lb.innerHTML = '<img alt=""><p></p>';
  document.body.appendChild(lb);
  const img = lb.querySelector('img');
  const cap = lb.querySelector('p');
  let last = null;
  const close = () => { lb.classList.remove('open'); document.body.style.overflow = ''; if (last) last.focus(); };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.zoom');
    if (!b) return;
    last = b;
    const src = b.dataset.full || (b.querySelector('img') || {}).src;
    img.src = src;
    img.alt = b.dataset.cap || '';
    cap.textContent = b.dataset.cap || '';
    lb.classList.add('open');
    document.body.style.overflow = 'hidden';
  });
  lb.addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && lb.classList.contains('open')) close(); });
})();
