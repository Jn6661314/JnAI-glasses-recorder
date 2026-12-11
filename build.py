# -*- coding: utf-8 -*-
"""JnAI 智能眼镜 APP 构建：javac -> d8 -> aapt -> 注入 sherpa/assets -> zipalign -> apksigner"""
import os, sys, shutil, subprocess, zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SDK = Path(os.environ.get('ANDROID_SDK_ROOT', 'C:/Users/Jn/AppData/Local/Android/Sdk'))
BT = SDK / 'build-tools' / '34.0.0'
AJAR = SDK / 'platforms' / 'android-34' / 'android.jar'
JDK = Path(os.environ.get('JNAI_JDK', 'C:/Program Files/Java/jdk1.8.0_291'))
JBR = Path('C:/Program Files/JetBrains/PyCharm 2026.1.2/jbr/bin/java.exe')
# 签名配置：从环境变量读取，不要把密钥/密码提交到仓库
KEYSTORE = Path(os.environ.get('JNAI_KEYSTORE', ''))
KS_ALIAS = os.environ.get('JNAI_KS_ALIAS', '')
KS_PASS  = os.environ.get('JNAI_KS_PASS', '')

# 本地引擎资产（复用之前调研成果）
ENGINE = Path(os.environ.get('JNAI_ENGINE', str(ROOT / 'engine')))
SHERPA_DEX = ENGINE / 'service/dexout/classes.dex'
SHERPA_AAR = ENGINE / 'aar/sherpa-onnx-static.aar'
SHERPA_SO  = ENGINE / 'libsherpa-arm64.so'
KOTLIN_STD = None  # 由 AAR classes.jar 内部已含 kotlin 引用，D8 需要 kotlin stdlib
MODEL      = ENGINE / 'model_sensevoice/model.int8.onnx'  # SenseVoice 中文模型（质量优于 Paraformer）
TOKENS     = ENGINE / 'model_sensevoice/tokens.txt'
WITH_ASR   = '--no-asr' not in sys.argv

# 本地 LLM：llama.cpp AAR + Qwen2.5-0.5B q4
LLM_DIR    = Path(os.environ.get('JNAI_LLM_DIR', str(ROOT / 'llm')))
LLM_JAR    = LLM_DIR / 'smolchat/classes.jar'
KOTLIN_JAR = LLM_DIR / 'kotlin-stdlib.jar'
COROUTINES_JAR = LLM_DIR / 'kotlinx-coroutines-core.jar'
LLM_SO_DIR = LLM_DIR / 'smolchat/jni/arm64-v8a'
LLM_SO_DIR32 = LLM_DIR / 'smolchat/jni/armeabi-v7a'
LLM_MODEL  = LLM_DIR / 'qwen2.5-0.5b-instruct-q4_0.gguf'
WITH_LLM   = '--no-llm' not in sys.argv

OUT=Path(os.environ.get('JNAI_BUILD_OUT', str(ROOT / 'build')))
SRC=ROOT/'src'
GEN=OUT/'gen'; CLASSES=OUT/'classes'; DEXOUT=OUT/'dexout'
UNSIGNED=OUT/'unsigned.apk'; ALIGNED=OUT/'aligned.apk'
FINAL=Path(os.environ.get('JNAI_OUT_APK', str(ROOT / 'JnAI-glasses-release.apk')))

def run(cmd, env=None, cwd=None):
    print('+', ' '.join(str(x) for x in cmd))
    r=subprocess.run([str(x) for x in cmd], env=env, cwd=cwd,
                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    out=r.stdout.decode('utf-8','replace')
    if out.strip(): print(out[-5000:])
    if r.returncode!=0: raise SystemExit('FAILED(%d): %s'%(r.returncode,cmd[0]))

def clean():
    for d in (GEN,CLASSES,DEXOUT):
        if d.exists(): shutil.rmtree(d)
        d.mkdir(parents=True,exist_ok=True)
    for f in (UNSIGNED,ALIGNED,FINAL):
        if f.exists(): f.unlink()

def extract_sherpa_jar():
    """从 AAR 解出 classes.jar 供 javac 解析 sherpa 类"""
    import zipfile, io
    jar = OUT / 'sherpa-classes.jar'
    with zipfile.ZipFile(SHERPA_AAR) as z:
        data = z.read('classes.jar')
    jar.write_bytes(data)
    return jar

def compile_java(sherpa_jar):
    javas=list(SRC.rglob('*.java'))
    env=os.environ.copy(); env['JAVA_HOME']=str(JDK)
    cp = str(AJAR) + os.pathsep + str(sherpa_jar)
    # LLM 通过反射调用，编译期无需依赖 Java 11 字节码的 AAR
    cmd=[JDK/'bin/javac.exe','-encoding','UTF-8','-source','8','-target','8',
         '-bootclasspath',AJAR,'-classpath',cp,'-d',CLASSES]+javas
    run(cmd,env=env)

def make_dex(sherpa_jar):
    classes=list(CLASSES.rglob('*.class'))
    inputs = list(classes)
    if WITH_LLM:
        inputs += [LLM_JAR, KOTLIN_JAR, COROUTINES_JAR]  # 作为输入打进 dex，而非仅 classpath
    cmd=[JBR,'-cp',BT/'lib/d8.jar','com.android.tools.r8.D8',
         '--lib',AJAR,'--classpath',sherpa_jar,'--min-api','21',
         '--output',DEXOUT]+inputs
    run(cmd)

def package():
    cmd=[BT/'aapt.exe','package','-f',
         '-M',ROOT/'AndroidManifest.xml','-S',ROOT/'res','-A',ROOT/'assets',
         '-I',AJAR,'-F',UNSIGNED]
    run(cmd)

    dexes=sorted(DEXOUT.glob('classes*.dex'))
    with zipfile.ZipFile(UNSIGNED,'a',zipfile.ZIP_DEFLATED) as z:
        for i,d in enumerate(dexes):
            name='classes.dex' if i==0 else 'classes%d.dex'%(i+1)
            z.write(d,name); print('  +',name)
        if WITH_ASR:
            # sherpa 库作为 classes2.dex（我们自己只产出 classes.dex）
            if len(dexes)==1:
                z.write(SHERPA_DEX,'classes2.dex'); print('  + classes2.dex (sherpa)')
            else:
                z.write(SHERPA_DEX,'classes3.dex'); print('  + classes3.dex (sherpa)')
            # native so
            z.write(SHERPA_SO,'lib/arm64-v8a/libsherpa-onnx-jni.so')
            print('  + libsherpa-onnx-jni.so')
            # ASR 模型（assets 相对路径，大小约 213MB，STORED 避免重复压缩）
            z.write(MODEL,'assets/model.int8.onnx',compress_type=zipfile.ZIP_STORED)
            print('  + model.int8.onnx')
            z.write(TOKENS,'assets/tokens.txt'); print('  + tokens.txt')
        if WITH_LLM:
            for so in sorted(LLM_SO_DIR.glob('*.so')):
                z.write(so,'lib/arm64-v8a/'+so.name); print('  + arm64',so.name)
            for so in sorted(LLM_SO_DIR32.glob('*.so')):
                z.write(so,'lib/armeabi-v7a/'+so.name); print('  + armv7',so.name)
            if LLM_MODEL.exists():
                z.write(LLM_MODEL,'assets/qwen.gguf',compress_type=zipfile.ZIP_STORED)
                print('  + qwen.gguf')
            else:
                print('  ! qwen.gguf missing, LLM disabled at runtime')

def sign():
    run([BT/'zipalign.exe','-f','-p','4',UNSIGNED,ALIGNED])
    env=os.environ.copy(); env['JAVA_HOME']=str(JDK)
    env['PATH']=str(JDK/'bin')+os.pathsep+env.get('PATH','')
    run([BT/'apksigner.bat','sign','--ks',KEYSTORE,'--ks-key-alias',KS_ALIAS,
         '--ks-pass','pass:'+KS_PASS,'--key-pass','pass:'+KS_PASS,
         '--v1-signing-enabled','true','--v2-signing-enabled','true',
         '--out',FINAL,ALIGNED],env=env)

if __name__=='__main__':
    print('ASR:', 'ON' if WITH_ASR else 'OFF', 'LLM:', 'ON' if WITH_LLM else 'OFF')
    clean()
    sherpa_jar = extract_sherpa_jar()
    compile_java(sherpa_jar)
    make_dex(sherpa_jar)
    package()
    sign()
    print('\nDONE:',FINAL, FINAL.stat().st_size if FINAL.exists() else 'MISSING')
