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
3. Host "Başlat"a basar; sorular sırayla gelir, her adım hostun tıklamasıyla ilerler (ayrıntı için "Etkinlik modu"); en sonda podyum gelir.

## Etkinlik modu

Canlı etkinlikler için akış tamamen host kontrolündedir; hiçbir adım kendiliğinden ilerlemez.

- **Akış:** soru açılır -> süre biter (veya host "Süreyi bitir"e basar) -> cevaplar kilitlenir, host ekranında "Süre doldu" ve cevap sayısı görünür -> host "Cevabı göster" -> sonuç ve sıralama aynı ekranda -> "Sonraki soru" (son soruda "Podyumu göster"). Herkes cevap verse bile soru açık kalır. Oyunculara doğru/yanlış bilgisi ancak "Cevabı göster"den sonra gider.
- **Süre kontrolü:** "⏸ Süreyi durdur / ▶ Devam" (süre sunucuda dondurulur, oyuncu ekranları da durur; durmuşken cevap verilebilir), "+10 sn" ve "Süreyi bitir". Hız puanı yalnızca etkin (durmamış) süreye göre hesaplanır.
- **Kısayollar (host):** Boşluk veya → = sonraki adım, P = duraklat/devam, H = ipucu göster.
- **Sonuç + sıralama:** "Cevabı göster"e basınca host ekranında doğru cevap, seçenek başına cevap sayısı, varsa cevap görseli ve ilk 10 sıralama (puan, bu sorudan kazanılan +puan ve sıra değişimi ▲▼) birlikte görünür; ayrı bir sıralama adımı yoktur. Aynı anda her telefonda kişinin kendi sonucu (doğru/yanlış, puan, doğru cevap) ile ilk 5 ve kendi sırası gösterilir (ilk 5 dışındaysa "… 37. Sen" satırı). Sunucu oyunculara tüm listeyi göndermez.
- **Bölümler:** soruya `section` (editörde "Bölüm") yazılırsa, bölüm bir önceki sorudan farklıysa önce tam ekran bölüm kartı çıkar (oyuncular "Yeni bölüm: X" görür); host tıklayınca soru başlar. Bölümü boş bırakılan soru önceki bölümden sayılır.
- **İpucu:** `hint` alanı dolu sorularda host "💡 İpucu göster" ile ipucunu host ekranına ve oyunculara yayınlar.
- **Büyük metin/emoji:** `display` (en fazla 60 karakter) host ekranında ve telefonlarda çok büyük, ortalanmış gösterilir. Telefonlarda soru metni yoktur; `display` bulmacanın kendisi olduğu için gösterilir. Telefonda cevap düğmelerinde seçenek metni de yazar.
- **Hızlı Düşün (ezber):** `memorizeSeconds` (0-60) > 0 ve soruda görsel varsa görsel o süre boyunca host ve telefonlarda tam boy gösterilir (cevap kapalı), sonra gizlenir; seçenekler ve süre başlar. Devam eden sorular görselsiz olabilir. Host "Ezberi geç" ile erkenden bitirebilir.
- **Cevap görseli:** `revealImage` ("Cevap görseli" yükleme) yalnızca host "Cevabı göster"e bastıktan sonra `/img/<PIN>/<soru>?reveal=1` adresinden sunulur ve sonuç ekranında gösterilir.
- **Soru tipleri:** her soruda `type` alanı vardır (editörde "Soru tipi"): `"choice"` (varsayılan, çoktan seçmeli), `"estimate"` (sayı tahmini) veya `"text"` (yazılı cevap). Bölüm kartı, ezber, süre, ipucu, görsel/ses ve "Cevabı göster" akışı üç tipte de aynıdır; host açık soruda yalnızca cevap sayısını görür, doğru cevap ve tahminler oyunculara/host'a ancak "Cevabı göster"de gider.
  - **En yakın tahmin (`estimate`):** alanlar `answer` (sayı), isteğe bağlı `answerMax` (verilirse doğru cevap `[answer, answerMax]` aralığıdır, örn. 12–15) ve `unit` (m, L, dk, yıl...). Telefonda sayısal giriş + birim + "Gönder"; `8.849`, `8849`, `8,5` kabul edilir (noktadan sonra tam 3 hane binlik ayıraç, virgül ondalıktır). Bir kez gönderilir, değiştirilemez. Puan "Cevabı göster"de hesaplanır: hata = aralığın dışındaysa en yakın uca uzaklık (içindeyse 0), göreli hata = hata / max(|doğru cevap|, 1); doğruluk puanı = puan × max(0, 1 − göreli hata / 0.5) (%50 ve üzeri hata = 0). En küçük hatalı oyuncu(lar) (beraberlikte paylaşılır) +%20 bonus alır; hıza göre en fazla +%5 küçük bir fark eklenir (yalnızca puan alanlara). Göreli hata ≤ %10 ise tahmin seri için "doğru" sayılır (seri bonusu normal). Zaman yalnızca sunucuda ölçülür. Host ekranında önce büyük doğru cevap, sonra en yakın 5 tahmin (ad, tahmin, fark) ve sıralama görünür.
  - **Yazılı cevap (`text`):** alan `accepted` (kabul edilen cevaplar; ilki ekranda gösterilen cevaptır). Telefonda metin kutusu (en fazla 80 karakter) + "Gönder"; bir kez gönderilir. Eşleştirme: iki taraf da Türkçe uyumlu küçük harfe çevrilir, aksan/şapka (ç→c, ğ→g, ı→i, ö→o, ş→s, ü→u, â→a...) ve noktalama kaldırılır, boşluklar tekilleştirilir; eşitse ya da 4 karakterden uzun cevaplarda Levenshtein uzaklığı ≤ max(1, ⌊uzunluk × 0,2⌋) ise (yazım hatası toleransı) doğrudur. Puan çoktan seçmeliyle aynıdır (hıza göre %30-%100 + seri). Host ekranında doğru cevap, "% doğru" ve en sık yazılan 5 yanlış cevap (sayısıyla) görünür. Oyuncu metinleri ekrana yalnızca `textContent` ile yazılır.
  - `options`/`correct` bu tiplerde kullanılmaz ama veride bırakılabilir (soru tekrar çoktan seçmeliye çevrilebilsin diye).
- **Örnek:** "Etkinlik – Quiz Night" quizi (31 soru; Klasik, En Yakın Tahmin, Emoji, Marka-Logo, Görsel Bütünlük, Hızlı Düşün, Sesli Soru bölümleri) hazır gelir. "Sesli Soru" bölümündeki soru yer tutucudur; düzenleyiciden ses ve seçenekleri ekleyin. "En Yakın Tahmin" soruları `estimate`, "Emoji Tahmin – Atasözü" ve "Marka – Logo" soruları `text` tipindedir (aynı değişiklik `data/quizzes2.json` içindeki "Etkinlik – 60 Soru" quizinde de yapılmıştır).

## Soru görselleri

Quiz düzenleyicide her soruya isteğe bağlı görsel eklenebilir ("Görsel ekle", "Kaldır"). Görsel tarayıcıda küçültülür (en uzun kenar 1280 px, JPEG ~%80; GIF'ler olduğu gibi kalır) ve sıkıştırmadan sonra 1 MB'ı aşarsa reddedilir. Görsel `data/quizzes.json` içinde soruyla birlikte (`image`, data URL) saklanır; bir quizdeki toplam görsel boyutu en fazla 25 MB'dır. Görseller oyunculara soket üzerinden gönderilmez; `/img/<PIN>/<soru>` adresinden, yalnızca o oyun için ve sorusu gösterilmiş sorular için sunulur.

## Soru sesleri

Her soruya isteğe bağlı ses eklenebilir ("Ses ekle"; MP3, OGG, WAV, M4A/AAC, WEBM; dosya başına en fazla 3 MB). Ses, soket sınırını aşmamak için parçalar halinde yüklenir ve soruyla birlikte `data/quizzes.json` içinde saklanır; bir quizdeki toplam medya (görsel + ses) en fazla 40 MB olabilir. Varsayılan olarak ses yalnızca host ekranında çalar (salondaki hoparlör); "Oyuncuların telefonunda da çal" işaretlenirse oyuncu ekranlarında da çalınır (mobilde otomatik çalma engellenirse "Sesi çal" düğmesi çıkar). Ses `/audio/<PIN>/<soru>` adresinden (Range destekli) ve yalnızca gösterilmiş sorular için sunulur; oyuncuya kapalı sesler host anahtarı olmadan indirilemez. "İndir"/"Yükle" sesleri de içerir.

**Yedekleme:** Render ücretsiz planında yeniden başlatmada yüklenen quizler (görselleriyle) kaybolabilir. Quiz listesindeki "İndir" düğmesiyle quizi JSON olarak indirip saklayın, gerekirse "Yükle" ile geri yükleyin.

## Puanlama

(Sayı tahmini ve yazılı cevap soruları için bkz. "Etkinlik modu > Soru tipleri".) Çoktan seçmeli: doğru cevap, sorunun azami puanının (varsayılan 1000) %30-%100'ü kadar puan kazandırır (ne kadar hızlıysa o kadar çok) + üst üste doğru cevap için seri bonusu.

## Notlar

- Host sayfadan ayrılırsa oyun biter; oyuncu ayrılırsa listeden düşer. Birden fazla oyun aynı anda çalışabilir.
- Oyun durumu bellekte tutulur; sunucu yeniden başlarsa aktif oyunlar kaybolur.

## Soru puanı

Quiz düzenleyicide her sorunun "Puan" alanı vardır (varsayılan 1000; 0, 500, 2000 vb. herhangi bir sayı). Hız puanı bu değerin %30-%100'ü, seri bonusu soru puanının %5'i kadardır (en fazla +%25). Değer `data/quizzes.json` içinde `points` olarak saklanır.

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
- Sınırlar: en fazla 30 quiz (`MAX_QUIZZES`), 50 eşzamanlı oyun, IP başına 3 oyun; IP başına eşzamanlı bağlantı sınırı `MAX_CONN_PER_IP` ile ayarlanır (varsayılan 600); oyuncu katılma denemeleri soket başına 10 sn'de 10, IP başına 10 sn'de `JOIN_MAX_PER_IP` (varsayılan 600) ile sınırlıdır (aynı Wi-Fi'deki sınıf tek IP görünür).
- Oyuncu yeniden bağlanma anahtarı tarayıcıda (sessionStorage) saklanır; aynı takma adı başka biri kullanamaz.
- Oyuncu bağlantısı koparsa (telefon uyuması vb.) aynı tarayıcıdan aynı PIN ve takma adla tekrar girerek puanını koruyarak devam edebilir; sayfa otomatik olarak da yeniden bağlanmayı dener.

### Yük testi
```
npm install
npm start
HOST_PASSWORD=parolaniz node scripts/loadtest.js http://localhost:3000 100
```
Sahte oyuncular PIN ile katılır, tüm soruları rastgele cevaplar; script host gibi davranıp her adımda (bölüm kartı, süreyi bitir, cevabı göster, sonraki) ilerletir ve özet (başarı, gecikme) yazdırır. Belirli bir quiz için `QUIZ="Etkinlik"` ortam değişkeni kullanılabilir.

### Kapasite ayarları
Büyük etkinlikler (300+ oyuncu) için ortam değişkenleri:
- `MAX_PLAYERS`: bir oyundaki en fazla oyuncu sayısı (varsayılan 500).
- `MAX_CONN_PER_IP`: tek IP'den en fazla eşzamanlı bağlantı (varsayılan 600). Tüm salon aynı Wi-Fi'yi (tek IP) kullanabildiği için yüksek tutulur.
- `JOIN_MAX_PER_IP`: tek IP'den 10 saniyede en fazla katılma denemesi (varsayılan 600).

## Kalıcı depolama (`DATA_DIR`)
Quizlerin yeniden dağıtımda kaybolmaması için bir kalıcı disk/volume bağlayın ve `DATA_DIR` ortam değişkenini o yola ayarlayın (örn. `DATA_DIR=/var/data`). Dizin boşsa ilk açılışta depodaki örnek quizler okunur ve ilk kayıtla birlikte oraya yazılır. Aktif oyun durumu hâlâ bellektedir (yeniden başlatmada kaybolur).

## Testler
```
npm install
npm test
```
`test/server.test.js` sunucuyu geçici bir `DATA_DIR` ile başlatıp host girişi, oturum token'ı, yetkisiz erişim ve tam bir oyun akışını (katıl, cevapla, kilitle, göster, sonraki) doğrular; ayrıca sayı tahmini puanlaması (en yakın bonusu, aralık), yazılı cevap eşleştirmesi (Türkçe karakter, yazım hatası, yanlış cevap) ve cevapların "Cevabı göster"den önce sızmadığını test eder. GitHub Actions aynı testleri her push'ta çalıştırır.
