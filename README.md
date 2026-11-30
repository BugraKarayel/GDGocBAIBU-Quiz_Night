# Quiz Night

Telefonlardan katılınan, çok oyunculu canlı bilgi yarışması (Node.js + Express + Socket.IO).

## Çalıştırma

```
npm install
npm start
```

Sunucu `PORT` ortam değişkenini kullanır (varsayılan 3000). Açılışta yerel ağ (LAN) adresi konsola yazılır.

- Host (sunucuyu yöneten): `http://localhost:3000/host`
- Oyuncular: aynı Wi-Fi'deki telefonlardan `http://<LAN-IP>:3000`

Windows güvenlik duvarı izin sorarsa "Özel ağlar"a izin ver.

## Kullanım

1. `/host` sayfasında bir quiz seç (örnek quiz hazır) veya yenisini oluştur; quizler `data/quizzes.json` dosyasına kaydedilir.
2. "Oyunu Başlat" ile 6 haneli PIN oluşur. Oyuncular PIN ve takma adla katılır (aynı ad iki kez kullanılamaz).
3. Host "Başlat"a basar; sorular sırayla gelir, süre bitince (veya herkes cevaplayınca) dağılım gösterilir, sonra sıralama, en sonda podyum.

## Soru görselleri

Quiz düzenleyicide her soruya isteğe bağlı görsel eklenebilir ("Görsel ekle", "Kaldır"). Görsel tarayıcıda küçültülür (en uzun kenar 1280 px, JPEG ~%80; GIF'ler olduğu gibi kalır) ve sıkıştırmadan sonra 1 MB'ı aşarsa reddedilir. Görsel `data/quizzes.json` içinde soruyla birlikte (`image`, data URL) saklanır; bir quizdeki toplam görsel boyutu en fazla 25 MB'dır. Görseller oyunculara soket üzerinden gönderilmez; `/img/<PIN>/<soru>` adresinden, yalnızca o oyun için ve sorusu gösterilmiş sorular için sunulur.

## Soru sesleri

Her soruya isteğe bağlı ses eklenebilir ("Ses ekle"; MP3, OGG, WAV, M4A/AAC, WEBM; dosya başına en fazla 3 MB). Ses, soket sınırını aşmamak için parçalar halinde yüklenir ve soruyla birlikte `data/quizzes.json` içinde saklanır; bir quizdeki toplam medya (görsel + ses) en fazla 40 MB olabilir. Varsayılan olarak ses yalnızca host ekranında çalar (salondaki hoparlör); "Oyuncuların telefonunda da çal" işaretlenirse oyuncu ekranlarında da çalınır (mobilde otomatik çalma engellenirse "Sesi çal" düğmesi çıkar). Ses `/audio/<PIN>/<soru>` adresinden (Range destekli) ve yalnızca gösterilmiş sorular için sunulur; oyuncuya kapalı sesler host anahtarı olmadan indirilemez. "İndir"/"Yükle" sesleri de içerir.

**Yedekleme:** Render ücretsiz planında yeniden başlatmada yüklenen quizler (görselleriyle) kaybolabilir. Quiz listesindeki "İndir" düğmesiyle quizi JSON olarak indirip saklayın, gerekirse "Yükle" ile geri yükleyin.

## Puanlama

Doğru cevap, sorunun azami puanının (varsayılan 1000) %50-%100'ü kadar puan kazandırır (ne kadar hızlıysa o kadar çok) + üst üste doğru cevap için seri bonusu.

## Notlar

- Host sayfadan ayrılırsa oyun biter; oyuncu ayrılırsa listeden düşer. Birden fazla oyun aynı anda çalışabilir.
- Oyun durumu bellekte tutulur; sunucu yeniden başlarsa aktif oyunlar kaybolur.

## Soru puanı

Quiz düzenleyicide her sorunun "Puan" alanı vardır (varsayılan 1000; 0, 500, 2000 vb. herhangi bir sayı). Hız puanı bu değerin %50-%100'ü, seri bonusu soru puanının %5'i kadardır (en fazla +%25). Değer `data/quizzes.json` içinde `points` olarak saklanır.

## İnternette yayınlama (Render / Railway, ~100 oyuncu)

Uygulama tek süreçte, bellekte çalışır; ~100 eşzamanlı oyuncu için yeterlidir. `PORT` ortam değişkeni okunur, `0.0.0.0` üzerinde dinler, ters vekil arkasında çalışması için `trust proxy` açıktır. Sağlık kontrolü: `/healthz`.

**Önemli: yalnızca TEK örnek (instance) çalıştırın.** Oyun durumu bellekte olduğundan birden fazla örnek (yatay ölçekleme) oyuncuları farklı sunuculara dağıtır ve oyun bozulur. Otomatik ölçeklemeyi kapatın / örnek sayısını 1 yapın.

### Render
1. Projeyi bir GitHub deposuna yükleyin.
2. Render > New > Web Service > depoyu seçin.
3. Runtime: Node (Build: `npm install`, Start: `npm start`) veya Docker (Dockerfile otomatik bulunur). Instance type: Free. Health Check Path: `/healthz`.
4. **Host parolası:** serviste Environment sekmesine gidin > Add Environment Variable > Key: `HOST_PASSWORD`, Value: güçlü bir parola > Save (servis yeniden başlar). `render.yaml` ile kurulumda Render parolayı sizden ister (`sync: false`). Parola tanımlı değilse `/host` internetten kullanılamaz.
5. Yayın adresi `https://<ad>.onrender.com` olur; host `/host` adresini açar, oyuncular ana adresi kullanır. WebSocket desteklenir.

### Railway
1. New Project > Deploy from GitHub repo (Dockerfile veya Nixpacks otomatik algılanır).
2. Settings > Networking > Generate Domain. Replica sayısı 1 kalmalıdır.

### Notlar
- Ücretsiz katmanda servis boşta uyur (Render ~15 dk sonra); oyundan önce `/host` sayfasını açıp uyandırın. Uyku/yeniden başlatma aktif oyunları siler.
- Disk geçici olabilir: ücretsiz katmanda `data/quizzes.json` değişiklikleri yeniden dağıtımda kaybolabilir (kalıcı disk/volume bağlayın veya quizleri depoya commit edin).
- `/host` sayfası `HOST_PASSWORD` ortam değişkeniyle korunur (açılışta parola sorar). Değişken tanımlı değilse host yalnızca localhost'tan çalışır ve sunucu uyarı yazar. Hatalı girişler IP başına dakikada 5 ile sınırlıdır.
- Sınırlar: en fazla 50 quiz, 50 eşzamanlı oyun, IP başına 3 oyun; IP başına eşzamanlı bağlantı sınırı `MAX_CONN_PER_IP` ile ayarlanır (varsayılan 600); oyuncu katılma denemeleri soket başına 10 sn'de 10, IP başına 10 sn'de `JOIN_MAX_PER_IP` (varsayılan 600) ile sınırlıdır (aynı Wi-Fi'deki sınıf tek IP görünür).
- Oyuncu yeniden bağlanma anahtarı tarayıcıda (sessionStorage) saklanır; aynı takma adı başka biri kullanamaz.
- Oyuncu bağlantısı koparsa (telefon uyuması vb.) aynı tarayıcıdan aynı PIN ve takma adla tekrar girerek puanını koruyarak devam edebilir; sayfa otomatik olarak da yeniden bağlanmayı dener.

### Yük testi
```
npm install
npm start
HOST_PASSWORD=parolaniz node scripts/loadtest.js http://localhost:3000 100
```
100 sahte oyuncu PIN ile katılır, tüm soruları rastgele cevaplar ve özet (başarı, gecikme) yazdırılır.

### Kapasite ayarları
Büyük etkinlikler (300+ oyuncu) için ortam değişkenleri:
- `MAX_PLAYERS`: bir oyundaki en fazla oyuncu sayısı (varsayılan 500).
- `MAX_CONN_PER_IP`: tek IP'den en fazla eşzamanlı bağlantı (varsayılan 600). Tüm salon aynı Wi-Fi'yi (tek IP) kullanabildiği için yüksek tutulur.
- `JOIN_MAX_PER_IP`: tek IP'den 10 saniyede en fazla katılma denemesi (varsayılan 600).
