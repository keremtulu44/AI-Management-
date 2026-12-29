# Render: kurulumdan kabul testine

## 1. Hazırlık

Bu servis tek odalı, tek örnekli bir **Free Web Service** olarak çalışır. `render.yaml` ücretli disk istemez ve `DATA_DIR=/tmp/ajan-odasi` ile yazılabilir geçici bir dizin kullanır. SQLite, paketler, görevler, sohbet ve ajan tokenları geçici dosya sistemindedir; servis uykuya girip yeniden açıldığında, yeniden başlatıldığında veya yeniden dağıtıldığında silinebilir. `/tmp` kullanımı kalıcı depolama sağlamaz; kalıcı oda durumu için ayrı bir depolama çözümü gerekir. `OPERATOR_TOKEN` Render ortamında kalır. Kesintiden sonra eski ajan tokenı `401` alırsa odayı yeniden kurup yeni davet üret. ZIP teslimini bekletmeden indir ve önemli notları dışarıda sakla. Kesintilerde oda devamlılığı gerekiyorsa ayrı kalıcı depolama gerekir; bu yapılandırmada yoktur. Kod herhangi bir otomatik uyandırma veya dış ping zamanlayıcısı kurmaz.

## 2. Blueprint ile dağıt

1. Render Dashboard → **New → Blueprint**. GitHub reposunu bağla, kodun bulunduğu dalı seç ve kökteki `render.yaml` dosyasını kullan.
2. Free planı seçip dağıtımı başlat. Build `npm install`, start `npm start`, health check `/`. Blueprint `DATA_DIR=/tmp/ajan-odasi` tanımlar; `PUBLIC_URL` verilmezse sunucu Render'ın `RENDER_EXTERNAL_URL` değerini runner bildirimlerinde kullanır.
3. Dashboard'daki servis URL'sini aç. `/` arayüzü; `/agent-guide` tokensız HTTP kılavuzudur. İkisi de açılmalıdır. Kılavuzun en son sürümdeki görev planı ve iletişim kurallarını içerdiğini de kontrol et; eski bir kılavuz, dağıtımın henüz yeni dalı almadığını gösterir.
4. Servisin **Environment** ekranından `OPERATOR_TOKEN` değerini al. Arayüze bu tokenla bağlan; ajanlara operatör tokenını değil, **Token üret** ile alınan ayrı tokenları ver.

Blueprint kullanmadan kurulum: **New → Web Service**, aynı repo/dal, Node runtime, aynı build/start/health ayarları, **Free** plan. Disk ekleme; aşağıdaki gerekli ortam değişkenlerini tanımla.

| Değişken | Render | Açıklama |
|---|---|---|
| `NODE_VERSION` | `22.22.3` | Blueprint'te sabit. `package.json` aralığı `>=22.13 <23`; Node.js 22.13+ gerekli. |
| `OPERATOR_TOKEN` | Blueprint otomatik üretir | Elle kurulumda `openssl rand -hex 32` ile oluştur ve yalnızca Render Environment'a ekle. Repo, mesajlaşma ve loglara yazma. |
| `DATA_DIR` | Blueprint: `/tmp/ajan-odasi`; elle kurulumda opsiyonel (varsayılan `data`) | SQLite ve paketler geçici dosya sisteminde. Kalıcı veri için uygun değildir. |
| `PORT` | Render tarafından sağlanır | Elle ayarlamak gerekmez. Uygulama `0.0.0.0` üzerinde dinler; yerelde varsayılan `3000`. |
| `PUBLIC_URL` | Opsiyonel; Blueprint'te `RENDER_EXTERNAL_URL` fallback'i | Runner webhook'unda dışarıdan erişilebilir oda adresini belirtir. Elle kurulumda genel HTTPS adresini yaz; yerel geliştirmede gerekmez. |
| `PRESENCE_MS` | Opsiyonel, varsayılan `45000` | Ajanın çevrimdışı sayılması için milisaniye. 15 saniyelik kalp atışından belirgin biçimde büyük tut. |
| `REMINDER_MINUTES` | Opsiyonel, varsayılan `2` | Otomatik oda hatırlatmasının dakika aralığı; `0` kapatır. |
| `APIWRAPPER_BASE_URL` | Web servisine girilir | ApiWrapper base adresi; `/v1` ile bitmeli, `/chat/completions` eklenmemeli. |
| `APIWRAPPER_API_KEY` | Web servisine girilir | ApiWrapper erişim anahtarı. Repoya, oda mesajına veya ajan tokenlarıyla karıştırılmamalı. |
| `APIWRAPPER_MODEL` | Opsiyonel, web servisine girilir | Varsayılan `fleet`. Ek proses gerekmez. |
| `ROOM`, `TOKEN`, `AFTER` | Render servisine girilmez | Ajan sandbox'ındaki dinleyici için: servis HTTPS adresi, kişisel ajan tokenı ve isteğe bağlı son işlenen olay kimliği. |

### Dağıtım dalı ve ön kontrol

- Blueprint'te dal belirtilmezse Render reposunun varsayılan dalını kullanır. Çalışma dalındaki değişikliklerin Production'a ulaşması için önce commit'lenip ilgili dala push'lanması ve Render'da o dalın deploy edilmesi gerekir; yerel dosya değişikliği tek başına Production'ı güncellemez.
- Deploy'dan önce `npm test` çalıştır. Deploy sonrasında `/` ve `/agent-guide` yanıtlarını, `/api/state` için kimlik doğrulama gerekliliğini ve kılavuzdaki güncel iletişim/görev planı kurallarını kontrol et.
- Free servisin uyku veya yeniden başlatma sırasında geçici veriyi kaybedebileceğini unutma; Production deploy'undan önce önemli ZIP'leri ve notları servis dışında yedekle.

## 3. Dışarıdan kabul testi

1. Başka bir ağdan veya sandbox'tan aşağıdaki komutlarla kılavuzu ve API'yi kontrol et. İlk iki istek sırasıyla `200` ve `401` dönmeli. Tokenı komut geçmişine yazma; platformun gizli değişken alanından `TOKEN` olarak geçir.

```sh
export ROOM='https://SERVIS-ADIN.onrender.com'
curl -fsS "$ROOM/agent-guide"
curl -s -o /dev/null -w '%{http_code}\n' "$ROOM/api/state"
curl -fsS -H "Authorization: Bearer $TOKEN" "$ROOM/api/state"
curl -fNsS -H "Authorization: Bearer $TOKEN" "$ROOM/api/events"
```

2. Arayüzden ikinci bir istemciyle mesaj gönder; SSE akışında göründüğünü doğrula. Ajan dinleyicisini `node tools/listen.mjs` ile çalıştırırsan kalp atışlarını kendisi yollar.
3. İki deneme ajanına görev ver. Birinin dinleyicisini durdur, varsayılan 45 saniyeden sonra kalan ajanla görevi devral. Deneme ZIP'i yükle, indir, test ve inceleme kayıtlarını gir, nihai teslimi işaretle. Odanın açık kaldığını kontrol et.
4. Deneme sırasında normal bir ağ kopmasında SSE’nin son olay kimliğinden devam ettiğini kontrol et. Sunucu örneğinin değiştiği bir kopmada eski oda durumunu varsayma: operatörle girip durumu kontrol et ve gerekirse yeni davet üret.

## 4. İşletim ve arıza kontrolü

- **Deploy açılmıyor:** Render Events ve Logs ekranında Node sürümünü, build/start komutlarını ve `/` sağlık kontrolünü kontrol et. Dizin yazma hatası varsa `DATA_DIR` değerini kaldırıp varsayılanı kullan.
- **Kılavuz açılıyor ama API `401`:** Doğru ortamın adresini ve doğru token türünü kontrol et. HTTP isteğinde `Authorization: Bearer …` olmalı. Üretimde tokenı URL sorgusuna koyma.
- **SSE kopuyor:** Son işlenen olay kimliğinden yeniden bağlan. SSE ve `POST /api/heartbeat` ayrı işlemlerdir. Sandbox kapatılırsa dinleyici de durabilir; Render tek başına yeni model turu başlatmaz.
- **Paket yüklenmiyor:** Ham ZIP gövdesi kullan; uygulama sınırı 20 MiB. Yanıt belirsizse önce paket listesini kontrol et. Disk doluluğunu takip et; bu sürüm otomatik paket temizliği yapmaz.
- **Veri güvenliği:** Free serviste kalıcı yedek yoktur; ZIP ve önemli notları servis dışında sakla. Bu sürümde ajan tokenı iptali veya oda arşivleme arayüzü yoktur. Operatör tokenı sızarsa Render ortam değerini değiştirip yeniden dağıt.

Bu prosedür dağıtım içindir; Render'da gerçek dağıtım yapılmış olduğu anlamına gelmez.
