import logging
import threading
import time
import re
import math
import serial

from datetime import datetime

logger = logging.getLogger(__name__)

# ppbRAE3000
class PIDReader:
    def __init__(self):
        self.serial_port = None
        self.baud_rate = None 
        self.unit = None 
        self.conc_queue = None

        self.timeout_limit = 30

        self.running = threading.Event()
        self.serial = None
        self.thread = None
        self.lock = threading.Lock()
        
    def _cleanup(self):
        """釋放資源"""
        with self.lock:
            if self.serial is None:
                logger.info("🔌 Conc 資源已釋放。")
                return
            try:
                self.serial.close()
            except Exception:
                pass
            self.serial = None
            logger.info("🔌 Conc 連線中斷，資源已釋放。")

    def stop(self):
        self.running.clear()
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=7.0)

    def _producer(self):
        """背景執行緒：持續讀取 PID 數據並放入 Queue"""
        first_failure_time = None
        empty_reads = 0
        timed_out = False
        last_valid = time.monotonic()
        transport_lost = False
        while self.running.is_set():
            if time.monotonic() - last_valid >= self.timeout_limit:
                logger.error("濃度儀器逾時：持續未收到有效量測")
                if not transport_lost and self.conc_queue is not None:
                    self.conc_queue.put({'_connection_state': 'invalid_timeout'})
                timed_out = True
                self.running.clear()
                break
            try:
                # 1. 嘗試連線 (如果尚未連線)
                with self.lock:
                    is_open = self.serial is not None and self.serial.is_open

                if not is_open:
                    logger.info(f"📡 嘗試連線至 PID: {self.serial_port}")
                    connect_start_time = time.monotonic()
                    while True:
                        if not self.running.is_set(): break
                        
                        try:
                            # 嘗試開啟連線
                            with self.lock:
                                self.serial = serial.Serial(
                                    port=self.serial_port,
                                    baudrate=self.baud_rate,
                                    timeout=2.0, # 這裡的 timeout 是指連上後的讀取逾時
                                    write_timeout=2.0
                                )
                            # 如果成功執行到這行，代表連線成功，跳出迴圈
                            break 
                        except serial.SerialException:
                            # 如果開啟失敗 (例如找不到 COM Port)
                            # 檢查是否已經嘗試超過 5 秒
                            if time.monotonic() - connect_start_time > 5.0:
                                raise # 超過時間，將錯誤往外拋，讓外層 catch 處理
                            
                            # 還沒超過時間，休息 1 秒後重試
                            time.sleep(1)
                    if not self.running.is_set():
                        break
                    logger.info(f"✅ PID 連線成功！ {self.serial_port}")
                    # 連線成功；失敗計時器改在「收到有效數據」時才重置（避免能開 COM 但儀器不回應時無限重連）
                    empty_reads = 0

                # 2. 發送指令 (模擬按下 'R')
                with self.lock:
                    self.serial.write(b'R')
                
                # 3. 讀取回應 (pyserial 的 readline 逾時只會回傳空位元組，不會拋例外)
                with self.lock:
                    raw_data = self.serial.readline()
                    received_at = time.monotonic()  # 讀取回應後立即記錄相對接收時間
                if not raw_data:
                    empty_reads += 1
                    if empty_reads >= 5:
                        raise ConnectionError("PID 儀器連續 5 次無回應")
                    continue
                empty_reads = 0
                if transport_lost and self.conc_queue is not None:
                    self.conc_queue.put({"_connection_state":"connected"})
                    transport_lost = False

                # 4. 解析數據
                try:
                    decoded_str = raw_data.decode('ascii', errors='ignore').strip()
                    # 抓取浮點數或整數
                    match = re.fullmatch(r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*ppb)?", decoded_str, re.IGNORECASE)
                    
                    if match:
                        val = float(match.group(1))
                        if not math.isfinite(val):
                            raise ValueError("non-finite concentration")
                        conc_packet = {
                            "timestamp": datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S"),
                            "conc": val,
                            "conc_unit": self.unit,
                            "_rx_monotonic": received_at  # 僅供後端時間配對
                        }
                        if self.conc_queue:
                            self.conc_queue.put(conc_packet)
                        first_failure_time = None
                        last_valid = received_at
                        transport_lost = False
                    else:
                        if decoded_str:
                            logger.warning(f"⚠️ PID 回傳無法解析: {decoded_str}")

                except ValueError:
                    logger.warning(f"⚠️ PID 數值轉換錯誤: {decoded_str}")

                time.sleep(0.1)

            except (serial.SerialException, ConnectionError) as e:
                if self.running.is_set() and self.conc_queue is not None:
                    self.conc_queue.put({"_connection_state": "lost"})
                    transport_lost = True
                logger.error(f"❌ PID 連線失敗: {e}")
                self._cleanup() 

                if not self.running.is_set(): break

                current_time = time.monotonic()
                # 如果是連續失敗的第一筆，紀錄開始時間
                if first_failure_time is None:
                    first_failure_time = current_time

                elapsed = current_time - first_failure_time       
                
                if elapsed >= self.timeout_limit:
                    logger.error(f"❌ PID 已超過 {self.timeout_limit} 秒無法連線，停止嘗試。")
                    timed_out = True
                    self.running.clear()
                    break
                else:
                    time.sleep(5)       # 等待 5 秒後再嘗試

            except Exception as e:
                logger.error(f"❌ PID 未預期錯誤: {e}")
                time.sleep(1)
        
        self._cleanup()
        if timed_out:
            logger.error("🏁 逾時連線，PID 讀取執行緒已停止。")
        self.conc_queue.put(None)

    def run(self):
        self.running.set()
        logger.info(f"🚀 開始處理 PID 數據...")
        self.thread = threading.Thread(target=self._producer, daemon=True)
        self.thread.start()

if __name__ == "__main__":
    import queue

    conc_queue = queue.Queue()
    conc_reader = PIDReader()
    conc_reader.serial_port = 'COM3'
    conc_reader.baud_rate = 9600
    conc_reader.unit = 'ppb'
    conc_reader.conc_queue = conc_queue
    conc_reader.run()

    try:
        while True:
            try:
                data = conc_queue.get(timeout=2)
                if data:
                    print(f"Received Concentration Data: {data}")
            except queue.Empty:
                print("No data received in the last 5 seconds.")
    except KeyboardInterrupt:
        print("Stopping Concentration Reader...")
        conc_reader.stop()
        time.sleep(2)

    # def _fake_producer(self):
    #     while self.running:
    #         try:
    #             # 模擬讀取濃度 
    #             fake_val = round(random.uniform(200, 1500), 2)
                
    #             # 封裝資料
    #             conc_packet = {
    #                 "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    #                 "conc": fake_val,
    #                 "conc_unit": self.unit
    #             }
                
    #             # 塞入 Queue
    #             self.conc_queue.put(conc_packet)
                
    #             # 控制頻率 (盡量接近 1 秒 1 次，與 GPS 同步)
    #             time.sleep(1) 
                
    #         except Exception as e:
    #             logger.error(f"濃度讀取錯誤: {e}")
    #             time.sleep(1)