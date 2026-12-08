import logging
import re
import threading
import queue
import time
import math
from collections import deque
from datetime import datetime
from Procedure.GPSReader import GPSReader
from Procedure.PIDReader import PIDReader
from Procedure.TSIReader import TSIReader
from Procedure.WindReader import WindReader
from Procedure.FirebaseManager import FirebaseManager
from Procedure.CameraReader import CameraReader
from Procedure.BackupManager import BackupManager

logger = logging.getLogger(__name__)


def _safe_dirname(name):
    """專案名稱要拿來當資料夾名稱：把 Windows 不允許的字元換成底線，避免建檔失敗或跑到別的資料夾"""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(name)).strip(" .")
    return cleaned or "project"

class _ConcentrationBuffer:
    """保存同一台電腦的相對接收時間、濃度及單位（單一 Reader 依序送入）。"""

    def __init__(self):
        self.samples = deque()

    def add(self, received_at, value, unit):
        self.samples.append((received_at, value, unit))

    def nearest(self, target, tolerance):
        """找容許範圍內最接近的讀值；等距時選較早收到的一筆。"""
        best = None
        best_error = float('inf')
        for sample in self.samples:
            received_at = sample[0]
            if received_at < target - tolerance:
                continue
            if received_at > target + tolerance:
                break
            error = abs(received_at - target)
            if error < best_error:
                best = sample
                best_error = error
        return best

    def prune(self, keep_from):
        while self.samples and self.samples[0][0] < keep_from:
            self.samples.popleft()


class RunProcedures:
    # 初始配對容許誤差：依 PID (0.1 s) / TSI (1 s) 的輪詢等待時間選定，需實機驗證。
    MATCH_TOLERANCE_SEC = {'PID': 0.5, 'TSI': 1.0}
    MAX_TAIL_WAIT_SEC = 30.0  # bound waiting for physical sample delay after Stop
    BACKUP_RETRY_SEC = 10.0
    CONC_HISTORY_SEC = 60.0  # 保留近期讀值，另外保護仍有待配對 GPS 所需的歷史資料。

    def __init__(self, cfg):
        self.cfg = cfg
        self._time_delay = float(cfg.TIME_DELAY)
        if not math.isfinite(self._time_delay) or self._time_delay < 0:
            raise ValueError("濃度延遲秒數必須為有限的非負數")
        self.timeout_limit = 60
        self.merger_thread = None
        self.running = False
        self._stop_requested = threading.Event()
        self._stop_lock = threading.Lock()
        self._stop_cutoff = None

        self.gps = GPSReader()
        self.gps.wifi_ip = self.cfg.GPS_IP
        self.gps.port = self.cfg.GPS_PORT  
        self.gps.timeout_limit = self.timeout_limit
        self.gps.gps_queue = self.cfg.GPS_QUEUE

        if self.cfg.CONC_INSTRUMENT == 'PID':
            self.conc = PIDReader()
            self.conc.serial_port = self.cfg.CONC_SERIAL_PORT
            self.conc.baud_rate = self.cfg.CONC_BAUDRATE
        elif self.cfg.CONC_INSTRUMENT == 'TSI':
            self.conc = TSIReader()
            self.conc.ip = self.cfg.CONC_IP
            self.conc.port = self.cfg.CONC_PORT
        else:
            raise ValueError(f"不支援的濃度儀器: {self.cfg.CONC_INSTRUMENT}")
        self.conc.unit = self.cfg.CONC_UNIT
        self.conc.timeout_limit = self.timeout_limit
        self.conc.conc_queue = self.cfg.CONC_QUEUE

        self.wind = WindReader()
        self.wind.update_interval = 300
        self.wind.api_key = self.cfg.WIND_API_KEY
        self.wind.wind_queue = self.cfg.WIND_QUEUE

        self.fb = FirebaseManager(
            key_path=self.cfg.FIREBASE_KEY, 
            db_url=self.cfg.DB_URL
        )
        
        self.backup = BackupManager()
        self.backup.save_dir = str(self.cfg.BASE_DIR / "backups" / _safe_dirname(self.cfg.PROJECT_NAME))
        self._backup_retry_at = 0.0
        self.is_backup_started = False
        self._backup_failed = False
        self._backup_missed = 0

        self.fb.project_name = self.cfg.PROJECT_NAME
        self.fb.data_queue = self.cfg.SHARED_QUEUE
        self.fb.prepare(self.cfg.BASE_DIR)

        self.camera = None
        if self.cfg.CAMERA_ENABLED:
            self.camera = CameraReader(
                camera_index=self.cfg.CAMERA_INDEX, 
                cooldown=1.0
            )
            self.camera.threshold = self.cfg.CAMERA_THRESHOLD
            self.camera.save_dir = str(self.cfg.BASE_DIR / "events_photos" / _safe_dirname(self.cfg.PROJECT_NAME))
            self.camera.camera_queue = self.cfg.CAMERA_QUEUE

    def _backup_failure(self, message):
        self.is_backup_started = False
        self._backup_failed = True
        self._backup_retry_at = time.monotonic() + self.BACKUP_RETRY_SEC
        logger.warning('%s；將每 %s 秒重試 CSV 備份', message, self.BACKUP_RETRY_SEC)
        self.fb.set_backup_warning(message + '；測繪持續，將自動重試備份。')

    def _ensure_backup_active(self):
        if self.is_backup_started or time.monotonic() < self._backup_retry_at:
            return
        if self.backup.start():
            self.is_backup_started = True
            if self._backup_failed:
                message = 'CSV 備份已恢復'
                if self._backup_missed:
                    message += f'；本次有 {self._backup_missed} 筆 CSV 寫入未確認，請檢查備份及雲端資料。'
                else:
                    message += '。'
                logger.warning(message)
                self.fb.set_backup_warning(message if self._backup_missed else '')
            self._backup_failed = False
        else:
            self._backup_failure('CSV 備份建立失敗')

    def _write_backup(self, row):
        self._ensure_backup_active()
        if not self.is_backup_started:
            self._backup_missed += 1
            return
        if self.backup.write(row) is False:
            self._backup_missed += 1
            self._backup_failure('CSV 備份寫入失敗')

    def _close_backup(self):
        if self.is_backup_started:
            if self.backup.stop() is False:
                self._backup_failed = True
                self.fb.set_backup_warning('CSV 備份關閉或落盤失敗，請檢查本機檔案及雲端資料。')
            self.is_backup_started = False
        if self._backup_failed and self._backup_missed:
            self.fb.set_backup_warning(f'CSV 備份異常；本次有 {self._backup_missed} 筆寫入未確認，請檢查本機及雲端資料。')

    def _queue_merger(self):
        """Own the entire local shutdown: stop GPS, finish tail, stop readers, close CSV, then finish cloud."""
        start = time.monotonic()
        last_gps = start
        gps_seen = False
        last_ts = ""
        last_upload = start
        last_no_gps_conc_rx = None
        conc_state = 'Connecting'
        conc_ended = False
        conc_invalid_timeout = False
        latest_conc = (None, self.conc.unit, start)
        wind_cache = {}
        gps_buffer = deque()
        conc_buffer = _ConcentrationBuffer()
        tolerance = self.MATCH_TOLERANCE_SEC[self.cfg.CONC_INSTRUMENT]
        wind_started = False
        cutoff = None
        deadline = None
        reason = 'stopped'
        unmatched = 0
        matched = 0
        cloud_failed = False
        conc_stopped = False
        camera_stopped = False

        def begin_stop(at, why):
            nonlocal cutoff, deadline, reason, camera_stopped
            if cutoff is None:
                cutoff = at
                deadline = at + self.MAX_TAIL_WAIT_SEC
                reason = why
                if why == 'stopped':
                    self.fb.set_state('Stopping')
                self.gps.stop()  # no new locations, but concentration continues for the tail
                if self.camera:
                    self.camera.stop()  # no new event photographs during tail-only sampling
                    camera_stopped = True
                logger.info('停止收集 GPS，完成尚未配對的尾端資料')
            elif why == 'error':
                reason = 'error'

        def accept_gps(packet):
            nonlocal last_ts, last_gps, gps_seen, wind_started
            if packet is None:
                begin_stop(time.monotonic(), 'timeout')
                return
            gps = packet.copy()
            rx = gps.pop('_rx_monotonic', None)
            if not isinstance(rx, (int, float)) or not math.isfinite(rx):
                logger.warning('GPS 缺少有效的相對接收時間，略過此筆')
                return
            # A manual Stop applies to reception time, including GPS already in the queue.
            requested = self._stop_cutoff
            effective_cutoff = cutoff if cutoff is not None else requested
            if effective_cutoff is not None and rx > effective_cutoff:
                return
            ts = gps.get('timestamp', '')
            if ts == last_ts:
                return
            last_ts = ts
            last_gps = rx
            gps_seen = True
            gps_buffer.append((rx + self._time_delay, gps))
            if gps.get('lat') is not None and gps.get('lon') is not None:
                self.wind.latest_loc = [gps['lat'], gps['lon']]
                if not wind_started and cutoff is None:
                    self.wind.run()
                    wind_started = True

        def drain_conc():
            nonlocal conc_ended, conc_state, latest_conc, conc_invalid_timeout
            while True:
                try:
                    packet = self.conc.conc_queue.get_nowait()
                except queue.Empty:
                    break
                if packet is None:
                    conc_ended = True
                    if cutoff is None and not self._stop_requested.is_set():
                        if not conc_invalid_timeout:
                            conc_state = 'Conc Lost'
                            self.fb.set_state('Conc Lost')
                        begin_stop(time.monotonic(), 'timeout')
                    continue
                if packet.get('_connection_state') == 'connected':
                    conc_state = 'Connecting'
                    continue
                if packet.get('_connection_state') == 'invalid_timeout':
                    conc_invalid_timeout = True
                    if self.camera:
                        self.cfg.CAMERA_QUEUE.put(None)
                    continue
                if packet.get('_connection_state') == 'lost':
                    if cutoff is None:
                        conc_state = 'Conc Lost'
                        if self.camera:
                            self.cfg.CAMERA_QUEUE.put(None)
                    continue
                rx = packet.get('_rx_monotonic')
                value = packet.get('conc')
                if not isinstance(rx, (int, float)) or not math.isfinite(rx):
                    logger.warning('濃度缺少有效的相對接收時間，略過此筆')
                    continue
                if not isinstance(value, (int, float)) or not math.isfinite(value):
                    continue
                if deadline is not None and rx > deadline:
                    continue
                unit = packet.get('conc_unit', latest_conc[1])
                if self.camera and cutoff is None and not self._stop_requested.is_set():
                    self.cfg.CAMERA_QUEUE.put((rx, value))
                conc_buffer.add(rx, value, unit)
                latest_conc = (value, unit, rx)
                conc_state = 'A'

        def add_wind(row):
            obs = wind_cache.get("觀測時間")
            if obs and not self.wind._is_obs_fresh(obs):
                wind_cache.clear()
            for dst, src in (('station_name','測站名稱'), ('wind_time','觀測時間'),
                             ('wind_speed','風速'), ('wind_dir','風向'),
                             ('temperature','溫度'), ('humidity','濕度')):
                row[dst] = wind_cache.get(src, '' if dst in ('station_name','wind_time') else None)

        def emit(row, upload):
            nonlocal cloud_failed
            if row.get('status') == 'All Lost':
                row['conc'] = None
            self._write_backup(row)
            if upload and not cloud_failed:
                try:
                    self.fb.enqueue(row)
                except Exception:
                    cloud_failed = True
                    logger.exception('待傳資料無法寫入本機 SQLite；停止測繪，請以 CSV 救援')
                    begin_stop(time.monotonic(), 'error')

        def finalize_one():
            nonlocal unmatched, matched, last_upload
            target, row = gps_buffer.popleft()
            match = conc_buffer.nearest(target, tolerance)
            row['conc'] = match[1] if match is not None else None
            row['conc_unit'] = match[2] if match is not None else latest_conc[1]
            add_wind(row)
            if match is None:
                # CSV audit only; no history/latest write, no false connection state.
                row['status'] = 'Unmatched'
                unmatched += 1
                emit(row, False)
            else:
                matched += 1
                emit(row, True)
            last_upload = time.monotonic()

        try:
            while True:
                if self._stop_requested.is_set():
                    begin_stop(self._stop_cutoff, 'stopped')
                # One blocking read keeps normal and tail loops responsive; drain queued fixes
                # before finishing, including those already received before the Stop command.
                try:
                    accept_gps(self.gps.gps_queue.get(timeout=0.1))
                except queue.Empty:
                    pass
                if self._stop_requested.is_set():
                    begin_stop(self._stop_cutoff, 'stopped')
                while True:
                    try:
                        accept_gps(self.gps.gps_queue.get_nowait())
                    except queue.Empty:
                        break
                if self._backup_failed and cutoff is None:
                    self._ensure_backup_active()
                now = time.monotonic()  # capture before draining readings
                drain_conc()
                # A concentration terminal event may have just stopped GPS. Drain the tail
                # produced during that call before deciding the run is finished.
                if cutoff is not None:
                    while True:
                        try:
                            accept_gps(self.gps.gps_queue.get_nowait())
                        except queue.Empty:
                            break
                while True:
                    try:
                        data = self.wind.wind_queue.get_nowait()
                    except queue.Empty:
                        break
                    if data is not None:
                        wind_cache.update(data)

                while gps_buffer and now >= gps_buffer[0][0] + tolerance:
                    finalize_one()

                if cutoff is not None:
                    if conc_ended or not gps_buffer or now >= deadline:
                        self.conc.stop()
                        conc_stopped = True
                        drain_conc()  # include readings completed during stop, within time cap
                        while gps_buffer:
                            finalize_one()
                        break
                else:
                    gps_lost = now - last_gps > 5.0
                    if conc_state == 'Conc Lost':
                        status = 'All Lost' if gps_lost else 'Conc Lost'
                    elif gps_lost:
                        status = 'GPS Lost'
                    elif not gps_seen or conc_state == 'Connecting':
                        status = 'Connecting'
                    else:
                        status = 'A'
                    self.fb.set_state(status)
                    # GPS is missing, but an independently valid recent concentration can
                    # still appear in the trend (existing GPS Lost behavior). No stale value.
                    if (gps_lost and not gps_buffer and self.gps.gps_queue.empty()
                            and conc_state == 'A' and latest_conc[0] is not None
                            and now - latest_conc[2] <= 5.0 and now - last_upload >= 1.0
                            and latest_conc[2] != last_no_gps_conc_rx):
                        row = {'timestamp': datetime.now().astimezone().strftime('%Y-%m-%d %H:%M:%S'),
                               'lat': None, 'lon': None, 'alt': None, 'status': 'GPS Lost',
                               'conc': latest_conc[0], 'conc_unit': latest_conc[1]}
                        add_wind(row)
                        emit(row, True)
                        last_upload = now
                        last_no_gps_conc_rx = latest_conc[2]

                if self.gps.gps_queue.empty():
                    keep_from = now - self.CONC_HISTORY_SEC
                    if gps_buffer:
                        keep_from = min(keep_from, gps_buffer[0][0] - tolerance)
                    conc_buffer.prune(keep_from)
        except Exception:
            reason = 'error'
            logger.exception('合併程序異常，嘗試保留尚未完成的 GPS')
            try:
                while gps_buffer:
                    finalize_one()
            except Exception:
                logger.exception('尾端資料保存失敗，請檢查本機儲存空間')
        finally:
            # Each cleanup is independent; a device exception must not skip CSV or outbox close.
            workers = [self.gps, self.wind] + ([] if conc_stopped else [self.conc])
            if self.camera and not camera_stopped:
                workers.append(self.camera)
            for worker in workers:
                try:
                    worker.stop()
                except Exception:
                    logger.exception('設備停止失敗')
            try:
                self._close_backup()
            finally:
                logger.info('本次完成配對 %s 筆；未配對 %s 筆（僅本機 CSV）', matched, unmatched)
                self.running = False
                self.fb.finish(reason)

    def stop(self):
        """Signal only once; let the merger finish before closing the CSV/cloud sender."""
        with self._stop_lock:
            if not self._stop_requested.is_set():
                self._stop_cutoff = time.monotonic()
                self._stop_requested.set()
        if self.merger_thread and self.merger_thread is not threading.current_thread():
            self.merger_thread.join(timeout=self.MAX_TAIL_WAIT_SEC + 25.0)
            if self.merger_thread.is_alive():
                logger.error('合併執行緒尚未結束，不可重新啟動或關閉程式')

    def has_live_workers(self):
        workers = [self.gps, self.conc, self.wind] + ([self.camera] if self.camera else [])
        threads = [self.merger_thread] + [getattr(w, 'thread', None) for w in workers]
        return any(t is not None and t.is_alive() for t in threads)

    def run(self):
        self.running = True
        logger.info('---程式開始---')
        try:
            if self._stop_requested.is_set():
                self.fb.finish('stopped')
                self.fb.run()  # restore any previous durable pending data
                return
            self.conc.run()
            self.gps.run()
            if self.camera:
                self.camera.run()
            self.merger_thread = threading.Thread(target=self._queue_merger, daemon=True)
            self.merger_thread.start()
            self.fb.run()
        finally:
            if self.merger_thread is not None and self.merger_thread.is_alive():
                self.stop()
            elif self.merger_thread is None:
                for worker in [self.gps, self.conc, self.wind] + ([self.camera] if self.camera else []):
                    try:
                        worker.stop()
                    except Exception:
                        logger.exception('啟動失敗後設備停止異常')
            self.running = False
